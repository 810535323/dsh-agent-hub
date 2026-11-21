# Agent Hub's private stdin JSON bridge. Only the send action can write into a desktop conversation.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$attempted = $false
$mutex = $null
$locked = $false
$composer = $null
$filled = $false

function Get-CodexProcesses {
    $session = (Get-Process -Id $PID).SessionId
    foreach ($process in @(Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue)) {
        if ($process.SessionId -ne $session) { continue }
        if ($process.ProcessName -ieq 'ChatGPT' -or $process.Path -match '(?i)WindowsApps[\\/]OpenAI\.Codex_|[\\/]Codex[\\/]app[\\/]Codex\.exe$') { $process; continue }
        if ($process.MainWindowHandle -eq 0) { continue }
        $name = [Text.StringBuilder]::new(256)
        [void][AgentHubCodexWindow]::GetClassName($process.MainWindowHandle, $name, $name.Capacity)
        if ($name.ToString() -eq 'Chrome_WidgetWin_1') { $process }
    }
}

function Result([string]$state, [string]$reason = '') {
    @{ state = $state; reason = $reason } | ConvertTo-Json -Compress
}

function Elements($root, $type, $scope = [System.Windows.Automation.TreeScope]::Descendants) {
    $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $type)
    foreach ($element in $root.FindAll($scope, $condition)) { $element }
}

function FrontDocument($root, $title) {
    $docs = @(Elements $root ([System.Windows.Automation.ControlType]::Document) | Where-Object { -not $_.Current.IsOffscreen })
    if ($docs.Count -lt 1 -or $docs[0].Current.Name -cne $title) { throw 'codex-desktop-document-mismatch' }
}

function ChatButton($root, $title, $project) {
    $found = @()
    foreach ($list in @(Elements $root ([System.Windows.Automation.ControlType]::List))) {
        $name = $list.Current.Name
        if ($name -notmatch '^(.*?) 中的聊天$|^Chats in (.+)$') { continue }
        $label = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
        foreach ($item in @(Elements $list ([System.Windows.Automation.ControlType]::ListItem) ([System.Windows.Automation.TreeScope]::Children))) {
            foreach ($button in @(Elements $item ([System.Windows.Automation.ControlType]::Button) | Where-Object { $_.Current.Name -ceq $title })) {
                $found += [pscustomobject]@{ Control = $button; Project = $label }
            }
        }
    }
    if ($found.Count -eq 1 -and $found[0].Project -ieq $project -and -not $found[0].Control.Current.IsOffscreen) { $found[0].Control }
}

function Buttons($root, $names) {
    Elements $root ([System.Windows.Automation.ControlType]::Button) | Where-Object { $names -ccontains $_.Current.Name -and -not $_.Current.IsOffscreen }
}

function AssertIdle($root, $request) {
    if (@(Buttons $root @('停止','停止生成','停止响应','Stop','Stop generating','Stop response')).Count) { throw 'codex-desktop-busy' }
    if ((Get-Item -LiteralPath $request.path).Length -ne [long]$request.offset) { throw 'codex-desktop-session-changed' }
}

function ReadValue($pattern) {
    return $pattern.Current.Value.Replace(([string][char]13 + [char]10), [string][char]10)
}

function AssertForeground($hwnd) {
    if ([AgentHubCodexWindow]::GetForegroundWindow() -ne $hwnd) { throw 'codex-desktop-focus-lost' }
}

function AssertNativeThread($hwnd, $sessionId) {
    if ($sessionId -notmatch '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { throw 'codex-desktop-invalid-session' }
    AssertForeground $hwnd
    $priorClipboard = [Windows.Forms.Clipboard]::GetDataObject()
    $before = [AgentHubCodexWindow]::GetClipboardSequenceNumber()
    $copied = 0
    try {
        # Codex's Copy chat deep link shortcut identifies the selected native thread.
        [Windows.Forms.SendKeys]::SendWait('^%l')
        $deadline = [DateTime]::UtcNow.AddSeconds(2)
        do {
            AssertForeground $hwnd
            $sequence = [AgentHubCodexWindow]::GetClipboardSequenceNumber()
            if ($sequence -ne $before) {
                $link = [Windows.Forms.Clipboard]::GetText().Trim()
                if ($link -match '^codex://threads/([0-9a-f-]{36})/?$') {
                    $copied = $sequence
                    if ($Matches[1] -ine $sessionId) { throw 'codex-desktop-session-mismatch' }
                    return
                }
                break
            }
            Start-Sleep -Milliseconds 60
        } while ([DateTime]::UtcNow -lt $deadline)
        throw 'codex-desktop-thread-id-unverified'
    } finally {
        # Avoid overwriting newer clipboard data from the user or another program.
        if ($copied -and [AgentHubCodexWindow]::GetClipboardSequenceNumber() -eq $copied) {
            if ($null -eq $priorClipboard) { [Windows.Forms.Clipboard]::Clear() }
            else { [Windows.Forms.Clipboard]::SetDataObject($priorClipboard, $true) }
        }
    }
}

try {
    $inputJson = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if ($inputJson.action -notin @('probe','send')) { throw 'codex-desktop-invalid-request' }
    Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class AgentHubCodexWindow {
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder name, int size);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
}
'@
    $processes = @(Get-CodexProcesses)
    $windows = @($processes | Where-Object { $_.MainWindowHandle -ne 0 })
    if ($inputJson.action -eq 'probe') {
        if ($processes.Count -eq 0) { Result 'absent' }
        elseif ($windows.Count -eq 1) { Result 'present' }
        else { Result 'unavailable' }
        return
    }
    if ($windows.Count -ne 1) { throw 'codex-desktop-window-unavailable' }

    $mutex = [Threading.Mutex]::new($false, 'Local\AgentHubCodexDesktop')
    try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw 'codex-desktop-busy' }
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
    $hwnd = $windows[0].MainWindowHandle
    if ([AgentHubCodexWindow]::IsIconic($hwnd)) { [void][AgentHubCodexWindow]::ShowWindow($hwnd, 9) }
    [void][AgentHubCodexWindow]::SetForegroundWindow($hwnd)
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    AssertIdle $root $inputJson
    $target = @(ChatButton $root $inputJson.title $inputJson.project)
    if ($target.Count -ne 1) { throw 'codex-desktop-chat-unavailable-or-ambiguous' }
    $target[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()

    $deadline = [DateTime]::UtcNow.AddSeconds(7)
    do {
        try { FrontDocument $root $inputJson.title; break } catch {
            if ([DateTime]::UtcNow -ge $deadline) { throw }
            Start-Sleep -Milliseconds 200
        }
    } while ($true)

    AssertNativeThread $hwnd $inputJson.session_id
    $edits = @(Elements $root ([System.Windows.Automation.ControlType]::Edit) |
        Where-Object { $_.Current.ClassName -match '\bProseMirror\b' -and -not $_.Current.IsOffscreen -and $_.Current.IsEnabled })
    if ($edits.Count -ne 1) { throw 'codex-desktop-composer-unavailable' }
    $composer = $edits[0]
    $pattern = $composer.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($pattern.Current.IsReadOnly -or (ReadValue $pattern) -ne '') { throw 'codex-desktop-composer-has-draft' }
    AssertIdle $root $inputJson
    FrontDocument $root $inputJson.title
    $composer.SetFocus()
    AssertForeground $hwnd
    $text = ([string]$inputJson.message).Replace(([string][char]13 + [char]10), [string][char]10)
    $filled = $true
    $pattern.SetValue($text)
    Start-Sleep -Milliseconds 300
    if ((ReadValue $pattern) -cne $text) { throw 'codex-desktop-composer-readback-failed' }
    AssertIdle $root $inputJson
    FrontDocument $root $inputJson.title
    AssertForeground $hwnd
    $send = @(Buttons $root @('发送','Send'))
    if ($send.Count -ne 1 -or -not $send[0].Current.IsEnabled) { throw 'codex-desktop-send-unavailable' }
    $invoke = $send[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    if ((ReadValue $pattern) -cne $text) { throw 'codex-desktop-composer-readback-failed' }
    $attempted = $true
    $invoke.Invoke()
    Result 'invoked'
} catch {
    if ($attempted) { Result 'indeterminate' }
    else {
        if ($filled) {
            try {
                FrontDocument $root $inputJson.title
                if ((ReadValue $pattern) -ceq $text) { $pattern.SetValue('') }
            } catch {}
        }
        $reason = $_.Exception.Message
        if ($reason -notmatch '^codex-desktop-[a-z-]+$') { $reason = 'codex-desktop-ui-unavailable' }
        Result 'blocked' $reason
    }
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    if ($mutex) { $mutex.Dispose() }
}
