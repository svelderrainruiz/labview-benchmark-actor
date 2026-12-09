// Scripted stand-ins for the trace collection helper process (ADR-0103), shared by the host-free trace tests.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

/** A scripted helper: `reply(message, out)` answers each protocol message the collector sends. */
export function fakeHelper(reply) {
  const process = new EventEmitter();
  process.stdin = new PassThrough();
  process.stdout = new PassThrough();
  process.stderr = new PassThrough();
  // Like a real process: its stdout closes when it exits, so a collector can tell that nothing followed.
  process.on('exit', () => process.stdout.end());
  process.killed = false;
  let exited = false;
  const exit = () => { if (!exited) { exited = true; setImmediate(() => process.emit('exit', 0)); } };
  process.kill = () => { process.killed = true; process.stdout.end(); exit(); };
  process.stdin.on('finish', exit);
  const sent = [];
  let source;
  let buffer = '';
  const out = {
    // A process that has exited writes nothing more (and a PassThrough would throw on a write after end).
    emit: (message) => { if (!process.stdout.writableEnded) process.stdout.write(`${JSON.stringify(message)}\n`); },
    raw: (text) => { if (!process.stdout.writableEnded) process.stdout.write(text); },
    end: () => process.stdout.end(),
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (source === undefined) {
        source = Buffer.from(line, 'base64').toString('utf8');
        out.emit({ event: 'hello' });
        continue;
      }
      const message = JSON.parse(line);
      sent.push(message);
      reply(message, out);
    }
  });
  const calls = [];
  const spawn = (command, args) => { calls.push({ command, args }); return process; };
  return { spawn, sent, calls, process, source: () => source };
}

/** The helper's own refusal of a volume that is not NTFS or ReFS (OpenChain in traceCollectHelper.ts). */
export const VOLUME_REFUSAL = 'Collection paths must be on an NTFS or ReFS volume.';

/** A helper on a volume formatted `fileSystem`: it opens both folders only on NTFS or ReFS, as the real helper does. */
export function volumeHelper(fileSystem) {
  return fakeHelper((message, out) => {
    if (message.op === 'open') {
      if (fileSystem === 'NTFS' || fileSystem === 'ReFS') out.emit({ event: 'opened', inbox: [], run: [], destination: null, receipt: null });
      else out.emit({ event: 'error', code: 'unsafe-path', message: VOLUME_REFUSAL });
    } else if (message.op === 'abort') {
      out.emit({ event: 'aborted' });
    }
  });
}

/** A helper that never answers after `hello` (a stalled start or a hung open). */
export const silentHelper = () => fakeHelper(() => undefined);

/** Node's failed-spawn path: no PID, an `error` from `spawn`, `close` but never `exit`. */
export function unstartableHelper() {
  const calls = [];
  const spawn = (command, args) => {
    calls.push({ command, args });
    const child = new EventEmitter();
    child.pid = undefined;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => false;
    setImmediate(() => {
      child.emit('error', Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT', syscall: `spawn ${command}` }));
      child.stdout.end();
      child.emit('close', -2);
    });
    return child;
  };
  return { spawn, calls };
}
