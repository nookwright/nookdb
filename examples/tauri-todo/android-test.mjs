import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

const serial = process.argv[2];
if (!/^emulator-\d+$/.test(serial)) throw Error('Usage: node android-test.mjs emulator-5554');
const app = 'dev.nookdb.example.todo';
const prefix = 'android-' + randomUUID();
const titles = ['first', 'second', 'pending'].map((name) => prefix + '-' + name);
console.log(serial, prefix);

function adb(...args) {
  return execFileSync(process.env.ADB || 'adb', ['-s', serial, ...args], {
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 8 * 1024 * 1024,
  }).trim();
}

async function until(label, check) {
  const deadline = Date.now() + 20000;
  do {
    const value = await check();
    if (value) return value;
    await sleep(150);
  } while (Date.now() < deadline);
  throw Error('Timed out waiting for ' + label);
}

let socket;
let port;
let sequence = 0;
let paused;
const pending = new Map();

function disconnect() {
  socket?.close();
  if (port) adb('forward', '--remove', 'tcp:' + port);
  port = undefined;
}

async function command(method, params = {}) {
  const id = ++sequence;
  const { promise, resolve, reject } = Promise.withResolvers();
  const timer = setTimeout(() => reject(Error(method + ' timed out')), 15000);
  try {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
    return await promise;
  } finally {
    clearTimeout(timer);
    pending.delete(id);
  }
}

async function evaluate(expression, returnByValue = true) {
  const reply = await command('Runtime.evaluate', { expression, returnByValue });
  if (reply.exceptionDetails)
    throw Error(reply.exceptionDetails.exception?.description ?? expression);
  return returnByValue ? reply.result.value : reply.result.objectId;
}

function launch() {
  const output = adb('shell', 'am', 'start', '-W', '-n', app + '/.MainActivity');
  assert.doesNotMatch(output, /Error|Exception|timeout/i);
}

async function restart() {
  disconnect();
  adb('shell', 'am', 'force-stop', app);
  launch();
  const pid = adb('shell', 'pidof', app);
  assert.match(pid, /^\d+$/);
  const endpoint = 'webview_devtools_remote_' + pid;
  await until(endpoint, () =>
    adb('shell', 'cat', '/proc/net/unix')
      .split(/\r?\n/)
      .some((line) => line.endsWith('@' + endpoint)),
  );
  port = adb('forward', 'tcp:0', 'localabstract:' + endpoint);
  const page = await until('WebView page', async () => {
    const response = await fetch('http://127.0.0.1:' + port + '/json/list', {
      signal: AbortSignal.timeout(3000),
    });
    return (await response.json()).find(
      (target) => target.type === 'page' && /^https?:\/\/tauri\.localhost\//.test(target.url),
    );
  });
  socket = new WebSocket(page.webSocketDebuggerUrl);
  socket.onmessage = ({ data }) => {
    const { id, result, error, method, params } = JSON.parse(data);
    if (method === 'Debugger.paused') paused = params;
    if (error) pending.get(id)?.reject(Error(error.message));
    else pending.get(id)?.resolve(result);
  };
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
  await until('todo form', () => evaluate('!!document.querySelector("form input")'));
  await evaluate('window.todoTest = (' + install + ')(' + JSON.stringify(titles) + ')');
  console.log('Started PID', pid);
}

// Evaluated in the example WebView. Use React's input event path for writes.
function install(names) {
  const input = document.querySelector('form input');
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  const rows = (name) =>
    [...document.querySelectorAll('li')].filter(
      (li) => li.querySelector('span').textContent === name,
    );
  return {
    add(index) {
      set.call(input, names[index]);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('button[type=submit]').click();
    },
    history(label) {
      const button = [...document.querySelectorAll('form button')].find(
        (item) => item.textContent === label,
      );
      if (!button || button.disabled) return false;
      button.click();
      return true;
    },
    click(index, selector) {
      const matches = rows(names[index]);
      if (matches.length !== 1) throw Error('Expected one matching todo');
      matches[0].querySelector(selector).click();
    },
    state() {
      return {
        busy: input.disabled,
        error: document.querySelector('[role=alert]')?.textContent ?? '',
        rows: names.map((name) => rows(name).map((li) => li.querySelector('input').checked)),
      };
    },
  };
}

async function expectRows(rows, interrupted = false) {
  await until('live rows ' + JSON.stringify(rows), async () => {
    const state = await evaluate('todoTest.state()');
    if (state.busy) return false;
    if (interrupted) assert.match(state.error, /unknown tx handle/i);
    else assert.equal(state.error, '');
    return JSON.stringify(state.rows) === JSON.stringify(rows);
  });
}

async function background() {
  adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
  await until('stopped activity', () =>
    /(?:mState|state)=STOPPED/i.test(adb('shell', 'dumpsys', 'activity', 'activities', app)),
  );
  launch();
}

async function interrupt(kill = false) {
  paused = undefined;
  // Tauri defines invoke as read-only. Pause at function entry before IPC.
  await command('Debugger.enable');
  const objectId = await evaluate('window.__TAURI_INTERNALS__.invoke', false);
  const { breakpointId } = await command('Debugger.setBreakpointOnFunctionCall', {
    objectId,
    condition: 'arguments[0] === "plugin:nookdb|commit_tx"',
  });
  await evaluate('setTimeout(() => todoTest.add(2), 0)');
  await until('commit breakpoint', () => paused);
  assert.ok(paused.hitBreakpoints.includes(breakpointId));
  if (kill) {
    // Stop while paused. Disconnecting the debugger first could resume the commit.
    adb('shell', 'am', 'force-stop', app);
    await restart();
    return;
  }
  await background();
  await command('Debugger.removeBreakpoint', { breakpointId });
  await command('Debugger.resume');
  await command('Debugger.disable');
}

try {
  await restart();
  await evaluate('todoTest.add(0)');
  await expectRows([[false], [], []]);
  await evaluate('todoTest.click(0, "input")');
  await expectRows([[true], [], []]);
  await until('undo available', () => evaluate('todoTest.history("Undo")'));
  await expectRows([[false], [], []]);
  await until('redo available', () => evaluate('todoTest.history("Redo")'));
  await expectRows([[true], [], []]);
  console.log('PASS undo and redo through commit notifications');
  for (let i = 0; i < 2; i++) {
    await background();
    await expectRows([[true], [], []]);
  }
  await evaluate('todoTest.add(1)');
  const saved = [[true], [false], []];
  await expectRows(saved);
  await restart();
  await expectRows(saved);
  console.log('PASS live insert, update, two resumes and restart');
  await interrupt();
  await expectRows(saved, true);
  await restart();
  await expectRows(saved);
  console.log('PASS interrupted commit rejected and absent after restart');
  await interrupt(true);
  await expectRows(saved);
  console.log('PASS process stopped before commit, pending row absent after restart');
  await evaluate('todoTest.add(2)');
  const all = [[true], [false], [false]];
  await expectRows(all);
  await restart();
  await expectRows(all);
  console.log('PASS retry persisted');
  for (const index of [2, 1]) {
    await evaluate('todoTest.click(' + index + ', "button")');
    all[index] = [];
    await expectRows(all);
  }
  // Keep one row to distinguish the loaded result from an initial empty list.
  await restart();
  await expectRows(all);
  await evaluate('todoTest.click(0, "button")');
  await expectRows([[], [], []]);
  console.log('PASS live deletes persisted alongside a surviving control row');
} finally {
  disconnect();
}
