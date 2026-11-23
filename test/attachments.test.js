import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { WebSocket } from 'ws'
import { Hub } from '../src/hub.js'
import { Worker } from '../src/worker.js'
import { frame, parseFrame } from '../src/protocol.js'
import { AttachmentReceiver, attachmentFrames, describeBundle, sanitizeAttachmentName } from '../src/attachments.js'
import { FakeAdapter, temp, until } from './helpers.js'

const MiB = 1024 * 1024
const txt = (name, data) => ({ name, bytes: Buffer.from(data) })
const fields = { task_id: 'task_' + randomUUID(), attempt_id: randomUUID(), binding_version: 1 }

function zip(entries) {
  const files = [], directory = []
  let offset = 0
  for (const [name, content] of Object.entries(entries)) {
    const filename = Buffer.from(name), data = Buffer.from(content)
    const local = Buffer.alloc(30), central = Buffer.alloc(46)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(filename.length, 26)
    central.writeUInt32LE(0x02014b50)
    local.copy(central, 6, 4, 28)
    central.writeUInt32LE(offset, 42)
    files.push(local, filename, data)
    directory.push(central, filename)
    offset += local.length + filename.length + data.length
  }
  const entriesBytes = Buffer.concat(directory), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(directory.length / 2, 8)
  end.writeUInt16LE(directory.length / 2, 10)
  end.writeUInt32LE(entriesBytes.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...files, entriesBytes, end])
}

test('attachments validate the extension and contents, with CSV and JSON opt-in', () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  assert.equal(describeBundle([txt('photo.PNG', png)]).manifest[0].mime, 'image/png')
  assert.equal(describeBundle([txt('note.md', '内容')]).manifest[0].mime, 'text/markdown')
  assert.throws(() => describeBundle([txt('report.html', Buffer.from([0xff]))]), { code: 'attachment-type' })
  for (const file of [txt('photo.png', 'plain text'), txt('note.txt', png), txt('run.exe', 'plain text'), txt('run.txt', '#!/bin/sh\n'), txt('word.docx', Buffer.from('504b0304', 'hex'))]) {
    assert.throws(() => describeBundle([file]), { code: 'attachment-type' })
  }
  assert.throws(() => describeBundle([txt('data.csv', 'a,b\n1,2\n')]), { code: 'attachment-type' })
  assert.equal(describeBundle([txt('data.csv', 'a,b\n1,2\n')], { allowData: true }).manifest[0].mime, 'text/csv')
  assert.equal(describeBundle([txt('data.json', '{"ok":true}')], { allowData: true }).manifest[0].mime, 'application/json')
  assert.throws(() => describeBundle([txt('data.json', '{oops}')], { allowData: true }), { code: 'attachment-type' })
})

test('binary attachment signatures and normal DOCX containers are recognized', () => {
  const docx = {
    '[Content_Types].xml': '<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships/>',
    'word/document.xml': '<document/>',
  }
  for (const [name, bytes, mime] of [
    ['file.pdf', Buffer.from('%PDF-1.7\n'), 'application/pdf'],
    ['photo.jpg', Buffer.from('ffd8ff', 'hex'), 'image/jpeg'],
    ['photo.jpeg', Buffer.from('ffd8ff', 'hex'), 'image/jpeg'],
    ['photo.webp', Buffer.from('52494646080000005745425056503820', 'hex'), 'image/webp'],
    ['photo.gif', Buffer.from('GIF89a'), 'image/gif'],
    ['letter.docx', zip(docx), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ]) assert.equal(describeBundle([txt(name, bytes)]).manifest[0].mime, mime)
  assert.throws(() => describeBundle([txt('file.pdf', Buffer.from('a55044462d312e37', 'hex'))]), { code: 'attachment-type' })
  assert.throws(() => describeBundle([txt('letter.docx', zip({ ...docx, 'word/vbaProject.bin': 'macro' }))]), { code: 'attachment-type' })
})

test('XLSX and PPTX must contain the matching Office document and reject macros and embedded objects', () => {
  for (const [name, mime, part, mainType] of [
    ['sheet.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xl/workbook.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'],
    ['slides.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'ppt/presentation.xml', 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'],
  ]) {
    const entries = {
      '[Content_Types].xml': '<Types><Override ContentType="' + mainType + '" PartName="/' + part + '"/></Types>',
      '_rels/.rels': '<Relationships/>',
      [part]: '<document/>',
    }
    assert.equal(describeBundle([txt(name, zip(entries))]).manifest[0].mime, mime)
    assert.throws(() => describeBundle([txt(name === 'sheet.xlsx' ? 'slides.pptx' : 'sheet.xlsx', zip(entries))]), { code: 'attachment-type' })
    assert.throws(() => describeBundle([txt(name, zip({ ...entries, 'fake/vbaProject.bin': 'macro' }))]), { code: 'attachment-type' })
    assert.throws(() => describeBundle([txt(name, zip({ ...entries, 'fake/embeddings/oleObject1.bin': 'object' }))]), { code: 'attachment-type' })
    const wrongManifest = entries['[Content_Types].xml'].replace('/' + part, '/other.xml')
    assert.throws(() => describeBundle([txt(name, zip({ ...entries, '[Content_Types].xml': wrongManifest }))]), { code: 'attachment-type' })
  }
})

test('ZIP attachments accept single-volume archives and reject truncated or invalid structure', () => {
  const archive = zip({ 'reports/summary.md': 'report' })
  const brokenEntry = Buffer.from(archive)
  const directory = archive.readUInt32LE(archive.length - 6)
  brokenEntry.writeUInt32LE(directory, directory + 42)
  for (const valid of [archive, zip({})]) {
    assert.equal(describeBundle([txt('reports.ZIP', valid)]).manifest[0].mime, 'application/zip')
  }
  for (const invalid of [Buffer.from('text'), archive.subarray(0, -1), brokenEntry]) {
    assert.throws(() => describeBundle([txt('reports.zip', invalid)]), { code: 'attachment-type' })
  }
})

test('attachment size limits use decoded bytes and include input and output', () => {
  const data = Buffer.alloc(10 * MiB, 97)
  const first = { name: 'one.txt', bytes: data }
  const second = { name: 'two.txt', bytes: data }
  assert.equal(describeBundle([first, second]).bytes.length, 20 * MiB)
  assert.throws(() => describeBundle([{ name: 'big.txt', bytes: Buffer.alloc(10 * MiB + 1) }]), { code: 'attachment-file-too-large' })
  assert.throws(() => describeBundle([first, second], { used: 1 }), { code: 'attachment-task-too-large' })
})

test('attachment names reject traversal, absolute paths, NTFS streams and reserved names', () => {
  for (const name of ['../a.txt', '..\\a.txt', '/a.txt', 'C:\\a.txt', 'C:a.txt', 'a.txt:secret', 'dir/a.txt', 'NUL.txt', 'COM¹.txt', 'a.txt ']) {
    assert.throws(() => sanitizeAttachmentName(name), { code: 'attachment-path' })
  }
  assert.equal(sanitizeAttachmentName(' 版本 #1.md'), '版本 _1.md')
  assert.throws(() => describeBundle([txt('a.txt', 'a'), txt('A.TXT', 'b')]), { code: 'attachment-name-conflict' })
})

test('attachment chunks reassemble in order, and invalid SHA-256 rejects the entire transfer', () => {
  const bytes = Buffer.alloc(2 * 512 * 1024 + 3, 97)
  const bundle = describeBundle([txt('two-chunks.txt', bytes)])
  const result = frame('task.result', { attachments: bundle.manifest }, fields)
  const chunks = [...attachmentFrames(result, bundle.bytes)]
  assert.equal(chunks.length, 3)
  assert.equal(Buffer.from(chunks[0].payload.data, 'base64').length, 512 * 1024)
  const receiver = new AttachmentReceiver()
  for (const chunk of chunks) receiver.push(parseFrame(Buffer.from(JSON.stringify(chunk))))
  assert.deepEqual(receiver.take(result).bytes, bytes)
  for (const chunk of chunks) receiver.push(chunk)
  const corrupt = { ...result, payload: { attachments: [{ ...bundle.manifest[0], sha256: '0'.repeat(64) }] } }
  assert.throws(() => receiver.take(corrupt), { code: 'attachment-sha256' })
  const wrongMime = { ...result, payload: { attachments: [{ ...bundle.manifest[0], mime: 'image/png' }] } }
  assert.throws(() => receiver.take(wrongMime), { code: 'attachment-type' })
  receiver.push(chunks[0]); receiver.push(chunks[2])
  assert.throws(() => receiver.take(result), { code: 'attachment-chunk' })
})

async function setup(t) {
  const dir = temp(t)
  const hub = await new Hub({ dbPath: join(dir, 'hub.sqlite'), adminToken: 'admin', port: 0, attachmentSourceDir: dir }).listen()
  t.after(() => hub.close())
  hub.bindMaster({ session_id: 'master', bot_id: 'wx', target_id: 'person' })
  const enrollment = hub.enroll({ code: hub.createPair('master').code, name: 'attachment worker' })
  const url = 'http://127.0.0.1:' + hub.server.address().port
  return { dir, hub, url, enrollment, endpoint: enrollment.device_id + ':harness' }
}

test('master and worker exchange a multi-chunk file and master can download the verified result', async (t) => {
  const { dir, hub, url, endpoint, enrollment } = await setup(t)
  const adapter = new FakeAdapter()
  const worker = await new Worker({ dbPath: join(dir, 'worker.sqlite'), config: { hub: url, ...enrollment, local_token: 'local', cwd: dir }, adapters: { harness: adapter }, localPort: 0 }).start()
  t.after(() => worker.close())
  await until(() => hub.listDevices('master')[0]?.endpoints[0]?.ready)
  const data = Buffer.alloc(10 * MiB, 98)
  writeFileSync(join(dir, 'input.txt'), data)
  const dispatch = await fetch(url + '/v2/task/dispatch', {
    method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ master_id: 'master', endpoint_id: endpoint, prompt: 'copy the input', attachments: ['input.txt'], return_attachments: true }),
  })
  assert.equal(dispatch.status, 200)
  const { task } = await dispatch.json()
  const run = await until(() => adapter.runs[0])
  assert.deepEqual(readFileSync(run.input_attachments[0].path), data)
  const output = join(run.output_dir, 'copy.txt')
  writeFileSync(output, data)
  worker.ws.terminate()
  await until(() => !worker.ready)
  adapter.finish(task.id, { status: 'completed', answer: 'copied' })
  await until(() => worker.store.pending().some(m => m.type === 'task.result' && m.payload.attachments?.length))
  unlinkSync(output)
  const complete = await until(() => hub.task('master', task.id).result)
  assert.equal(complete.answer, 'copied')
  assert.equal(complete.attachments[0].sha256, createHash('sha256').update(data).digest('hex'))
  assert.deepEqual(readFileSync(complete.attachments[0].path), data)
  assert.equal(hub.listDevices('master')[0].protocol_version, '0.4.0')
  const request = `${url}/v2/task/attachment?master_id=master&task_id=${task.id}&name=copy.txt`
  const response = await fetch(request, { headers: { Authorization: 'Bearer admin' } })
  assert.equal(response.headers.get('content-type'), 'text/plain')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), data)
  assert.equal((await fetch(request)).status, 401)
  assert.equal((await fetch(request.replace('master_id=master', 'master_id=other'), { headers: { Authorization: 'Bearer admin' } })).status, 400)
})

test('HTML and ZIP transfer in both directions and download as files', async (t) => {
  const { dir, hub, url, endpoint, enrollment } = await setup(t)
  const adapter = new FakeAdapter()
  const worker = await new Worker({ dbPath: join(dir, 'worker.sqlite'), config: { hub: url, ...enrollment, local_token: 'local', cwd: dir }, adapters: { harness: adapter }, localPort: 0 }).start()
  t.after(() => worker.close())
  await until(() => hub.listDevices('master')[0]?.endpoints[0]?.ready)
  const html = Buffer.from('<!doctype html><meta charset="utf-8"><title>测试</title><p>结果</p>')
  const archive = zip({ 'reports/summary.html': html })
  writeFileSync(join(dir, 'source.htm'), html)
  writeFileSync(join(dir, 'reports.zip'), archive)
  const task = hub.dispatch('master', { endpoint_id: endpoint, prompt: 'copy the reports', attachments: ['source.htm', 'reports.zip'], return_attachments: true })
  const run = await until(() => adapter.runs[0])
  assert.equal(run.input_attachments[0].mime, 'text/html')
  assert.deepEqual(readFileSync(run.input_attachments[0].path), html)
  assert.equal(run.input_attachments[1].mime, 'application/zip')
  assert.deepEqual(readFileSync(run.input_attachments[1].path), archive)
  assert.equal(existsSync(join(dir, '.agent-hub-attachments', task.id, 'inputs', 'reports')), false)
  writeFileSync(join(run.output_dir, 'report.html'), html)
  writeFileSync(join(run.output_dir, 'result.zip'), archive)
  adapter.finish(task.id, { status: 'completed', answer: 'copied' })
  const result = await until(() => hub.task('master', task.id).result)
  assert.equal(result.attachments.find(file => file.name === 'report.html').mime, 'text/html')
  assert.equal(result.attachments.find(file => file.name === 'result.zip').mime, 'application/zip')
  const query = new URLSearchParams({ master_id: 'master', task_id: task.id, name: 'report.html' })
  const response = await fetch(url + '/v2/task/attachment?' + query, { headers: { Authorization: 'Bearer admin' } })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/octet-stream')
  assert.match(response.headers.get('content-disposition'), /^attachment;/)
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), html)
  query.set('name', 'result.zip')
  const download = await fetch(url + '/v2/task/attachment?' + query, { headers: { Authorization: 'Bearer admin' } })
  assert.equal(download.status, 200)
  assert.equal(download.headers.get('content-type'), 'application/zip')
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), archive)
})

test('worker persists and retries a checksum rejection when the dispatch ACK is lost', async (t) => {
  const { dir, hub, url, endpoint, enrollment } = await setup(t)
  const adapter = new FakeAdapter()
  const worker = await new Worker({ dbPath: join(dir, 'worker.sqlite'), config: { hub: url, ...enrollment, local_token: 'local', cwd: dir }, adapters: { harness: adapter }, localPort: 0 }).start()
  t.after(() => worker.close())
  await until(() => hub.listDevices('master')[0]?.endpoints[0]?.ready)
  const socket = hub.connections.get(enrollment.device_id).ws
  const send = socket.send.bind(socket)
  socket.send = (raw) => {
    const m = JSON.parse(raw)
    if (m.type === 'task.dispatch' && m.payload.attachments) {
      m.payload.attachments[0].sha256 = '0'.repeat(64)
      return send(JSON.stringify(m))
    }
    return send(raw)
  }
  const workerSend = worker.send.bind(worker)
  let dropped = false
  worker.send = m => {
    if (!dropped && m.type === 'ack' && m.payload.attachment_error) { dropped = true; worker.ws.terminate(); return }
    workerSend(m)
  }
  writeFileSync(join(dir, 'input.txt'), 'hello')
  const task = hub.dispatch('master', { endpoint_id: endpoint, prompt: 'this must not run', attachments: ['input.txt'] })
  const result = await until(() => hub.task('master', task.id).result)
  assert.equal(result.status, 'failed')
  assert.equal(result.attachment_error, 'attachment-sha256')
  assert.equal(dropped, true)
  assert.equal(hub.store.pending().some(m => m.task_id === task.id), false)
  assert.deepEqual(adapter.runs, [])
  assert.equal(existsSync(join(dir, '.agent-hub-attachments', task.id, 'inputs')), false)
})

test('hub records a bad output checksum without publishing bytes or discarding the text result', async (t) => {
  const { dir, hub, url, endpoint, enrollment } = await setup(t)
  const adapter = new FakeAdapter()
  const worker = await new Worker({ dbPath: join(dir, 'worker.sqlite'), config: { hub: url, ...enrollment, local_token: 'local', cwd: dir }, adapters: { harness: adapter }, localPort: 0 }).start()
  t.after(() => worker.close())
  await until(() => hub.listDevices('master')[0]?.endpoints[0]?.ready)
  const send = worker.send.bind(worker)
  worker.send = m => send(m.type === 'task.result' && m.payload.attachments
    ? { ...m, payload: { ...m.payload, attachments: m.payload.attachments.map(file => ({ ...file, sha256: '0'.repeat(64) })) } }
    : m)
  const task = hub.dispatch('master', { endpoint_id: endpoint, prompt: 'produce a file', return_attachments: true })
  const run = await until(() => adapter.runs[0])
  writeFileSync(join(run.output_dir, 'note.txt'), 'hello')
  adapter.finish(task.id, { status: 'completed', answer: 'text survives' })
  const result = await until(() => hub.task('master', task.id).result)
  assert.equal(result.answer, 'text survives')
  assert.equal(result.attachment_error, 'attachment-sha256')
  assert.equal(result.attachments, undefined)
  assert.equal(existsSync(join(dir, 'attachments', task.id, 'results')), false)
  await until(() => worker.store.pending().length === 0)
})

test('Codex continuation uses the original input snapshot in the actual execution task', async (t) => {
  const { dir, hub, url, endpoint, enrollment } = await setup(t)
  const adapter = new FakeAdapter()
  const worker = await new Worker({
    dbPath: join(dir, 'worker.sqlite'), config: { hub: url, ...enrollment, local_token: 'local', cwd: dir },
    adapters: { harness: adapter }, localPort: 0,
    codexDesktop: { platform: 'win32', invoke: async () => ({ state: 'absent' }) },
  }).start()
  t.after(() => worker.close())
  await until(() => hub.listDevices('master')[0]?.endpoints[0]?.ready)
  const input = join(dir, 'input.txt')
  writeFileSync(input, 'original bytes')
  const search = hub.dispatch('master', {
    endpoint_id: endpoint, prompt: 'continue the notes', codex: { mode: 'continue' },
    attachments: ['input.txt'], return_attachments: true,
  })
  const lookup = await until(() => adapter.runs[0])
  assert.equal(lookup.input_attachments, undefined)
  assert.equal(lookup.output_dir, undefined)
  writeFileSync(input, 'changed bytes')
  adapter.finish(search.id, {
    status: 'completed', answer: JSON.stringify({
      codex_session_search: { available: true, candidates: [{ session_id: randomUUID(), title: 'notes', cwd: dir, state: 'idle' }] },
    }),
  })
  const execute = await until(() => adapter.runs[1])
  assert.equal(readFileSync(execute.input_attachments[0].path, 'utf8'), 'original bytes')
  assert.ok(execute.output_dir.includes(execute.id))
  assert.equal(hub.task('master', search.id).codex_resolution.task_id, execute.id)
  adapter.finish(execute.id)
  await until(() => hub.task('master', execute.id).result)
})

test('hub records missing capabilities and downgrades an old worker to text without reading requested files', async (t) => {
  const { dir, hub, url, endpoint, enrollment } = await setup(t)
  const socket = new WebSocket(url.replace(/^http/, 'ws') + '/v2/worker?device_id=' + enrollment.device_id, { headers: { Authorization: 'Bearer ' + enrollment.token }, maxPayload: 256 * 1024 })
  t.after(() => socket.terminate())
  const messages = []
  socket.on('message', raw => messages.push(JSON.parse(String(raw))))
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
  socket.send(JSON.stringify({ version: 2, message_id: 'old-hello', type: 'hello', payload: { endpoints: [{ runtime: 'harness', binding_version: 1, ready: true, session_id: 'old-session' }] } }))
  await until(() => messages.some(m => m.type === 'hello.ready'))
  assert.deepEqual(hub.listDevices('master')[0].capabilities, [])
  const task = hub.dispatch('master', { endpoint_id: endpoint, prompt: 'text still runs', attachments: ['missing.txt'], return_attachments: true })
  assert.equal(task.attachment_status, 'unsupported-peer')
  const dispatch = await until(() => messages.find(m => m.type === 'task.dispatch'))
  assert.equal(dispatch.version, 2)
  assert.equal(dispatch.payload.prompt, 'text still runs')
  assert.equal(dispatch.payload.attachments, undefined)
  socket.send(JSON.stringify(frame('task.result', { status: 'completed', answer: 'old text' }, { ...dispatch, type: 'task.result', message_id: 'old-result' })))
  await until(() => hub.task('master', task.id).result?.answer === 'old text')
  assert.equal(messages.some(m => m.type === 'task.attachment.chunk'), false)
  assert.equal(existsSync(join(dir, 'missing.txt')), false)
})
