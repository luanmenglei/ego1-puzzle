// Web Bluetooth transport for the EGO1 UART bridge. No application state is
// changed until a complete, matching FPGA snapshot arrives.
(() => {
  'use strict';
  const POLL_MS = 300;
  const REPLY_MS = 1600;
  const RETRY_MS = [500, 1200, 2500];

  function uuid(value, fallback) {
    const text = String(value || '').trim().toLowerCase().replace(/^0x/, '') || fallback;
    if (/^(?:[\da-f]{4}|[\da-f]{8})$/.test(text))
      return text.padStart(8, '0') + '-0000-1000-8000-00805f9b34fb';
    if (/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(text)) return text;
    throw new Error('请输入 4 位、8 位十六进制或完整的蓝牙 UUID。');
  }

  function decode(frame) {
    const board = [];
    for (let i = 0; i < 9; ++i) {
      const byte = frame[2 + (i >> 1)];
      board.push(i % 2 ? byte & 15 : byte >> 4);
    }
    const filled = frame[6] & 15;
    const flags = frame[8];
    const phase = flags & 7;
    if (phase > 4 || filled > 9 || frame[10] > 1 || board.some(n => n > 8) ||
        new Set(board.slice(0, filled)).size !== filled) return null;
    return {
      board, filled, phase, valid: frame[7] >> 4, invalid: frame[7] & 15,
      canRedo: !!(flags & 128), canUndo: !!(flags & 64), solvable: !!(flags & 32),
      moveError: !!(flags & 16), initError: !!(flags & 8),
      hint: frame[9], demo: !!frame[10]
    };
  }

  function explain(error) {
    if (error.name === 'NotFoundError') return '未找到指定的蓝牙服务或特征，请核对设备及 UUID。';
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError')
      return '请允许浏览器访问附近设备，并在 HTTPS 页面中重试。';
    if (error.name === 'NetworkError') return '蓝牙连接失败，请检查电源、距离及其他应用的连接。';
    return /[\u4e00-\u9fff]/.test(error.message) ? error.message : '蓝牙通信失败，请检查设备后重试。';
  }

  class BoardBLE {
    static supported() {
      return globalThis.isSecureContext !== false &&
        typeof globalThis.navigator?.bluetooth?.requestDevice === 'function';
    }

    constructor({ onState = () => {}, onStatus = () => {} } = {}) {
      this.onState = onState;
      this.onStatus = onStatus;
      this.seq = 0;
      this.generation = 0;
      this.receive = event => this._receive(event.target.value);
      this.lost = () => this._retry(0, '蓝牙连接已中断');
    }

    async connect({ service, write, notify } = {}) {
      this._close();
      const generation = this.generation;
      let selecting = false;
      try {
        if (globalThis.isSecureContext === false)
          throw new Error('网页蓝牙需要 HTTPS，请通过安全地址打开。');
        if (!BoardBLE.supported())
          throw new Error('此浏览器没有提供网页蓝牙，请更新 Edge 或改用安卓 Chrome。');
        this.ids = { service: uuid(service, 'ffe0'), write: uuid(write, 'ffe1'), notify: uuid(notify, 'ffe1') };
        this.onStatus('connecting', '请选择开发板的蓝牙模块');
        // Must run synchronously in the button's click handler.
        selecting = true;
        const device = await navigator.bluetooth.requestDevice({
          acceptAllDevices: true, optionalServices: [this.ids.service]
        });
        selecting = false;
        this._check(generation);
        this.device = device;
        this.onStatus('connecting', '正在同步开发板棋盘');
        return await this._open(generation);
      } catch (error) {
        this._check(generation);
        const message = selecting && error.name === 'NotFoundError' ? '未选择蓝牙设备。' : explain(error);
        this.disconnect(message);
        throw new Error(message);
      }
    }

    _check(generation) {
      if (generation !== this.generation) throw new Error('连接已取消。');
    }

    async _open(generation) {
      let timer;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('蓝牙连接超时。')), 10000);
        this.cancelSetup = () => reject(new Error('连接已取消。'));
      });
      try {
        const state = await Promise.race([this._subscribe(generation), deadline]);
        this._check(generation);
        if (!this.device.gatt.connected) throw new Error('蓝牙连接已中断。');
        this.device.addEventListener('gattserverdisconnected', this.lost);
        this.online = true;
        this.onStatus('online', '已同步开发板');
        this._publish(state);
        return state;
      } finally {
        clearTimeout(timer);
        if (generation === this.generation) this.cancelSetup = null;
      }
    }

    async _subscribe(generation) {
      const device = this.device;
      const ids = this.ids;
      const server = await device.gatt.connect();
      if (generation !== this.generation && device !== this.device) server.disconnect();
      this._check(generation);
      const service = await server.getPrimaryService(ids.service);
      this._check(generation);
      const writer = await service.getCharacteristic(ids.write);
      this._check(generation);
      const reader = ids.notify === ids.write ? writer : await service.getCharacteristic(ids.notify);
      this._check(generation);
      if (!reader.properties.notify && !reader.properties.indicate)
        throw new Error('通知特征不支持 Notify 或 Indicate，请核对 UUID。');
      if (!writer.properties.write && !writer.properties.writeWithoutResponse)
        throw new Error('写入特征不可写，请核对 UUID。');
      this.writer = writer;
      this.reader = reader;
      reader.addEventListener('characteristicvaluechanged', this.receive);
      await reader.startNotifications();
      this._check(generation);
      return this._request(0);
    }

    // BLE may fragment a snapshot or deliver several in the same notification.
    // Shift by one byte on bad frames so an embedded next header is not lost.
    _receive(view) {
      const pending = this.pending;
      if (!pending) return;
      const buffer = pending.buffer;
      for (let i = 0; i < view.byteLength; ++i) {
        buffer.push(view.getUint8(i));
        while (buffer.length && buffer[0] !== 0x5a) buffer.shift();
        if (buffer.length < 12) continue;
        if (buffer[1] === pending.seq && buffer.reduce((a, b) => a ^ b) === 0) {
          const state = decode(buffer);
          if (state) return pending.resolve(state);
        }
        buffer.shift();
      }
    }

    async _request(cmd) {
      const seq = this.seq = (this.seq + 1) & 255;
      const bytes = Uint8Array.of(0xa5, seq, cmd, 0xa5 ^ seq ^ cmd);
      const writer = this.writer;
      const response = new Promise((resolve, reject) => {
        this.pending = { seq, resolve, reject, buffer: [] };
      });
      const pending = this.pending;
      let timer;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('开发板未响应，请检查位流、串口速率及 UUID。')), REPLY_MS);
      });
      try {
        const write = writer.properties.write && writer.writeValueWithResponse ||
          writer.properties.writeWithoutResponse && writer.writeValueWithoutResponse || writer.writeValue;
        const both = Promise.all([response, write.call(writer, bytes)]);
        const [state] = await Promise.race([both, deadline]);
        return state;
      } finally {
        clearTimeout(timer);
        if (this.pending === pending) this.pending = null;
      }
    }

    _publish(state) {
      this.pollTimer = setTimeout(() => {
        this.poll = this._exchange(0);
        this.poll.catch(() => {}); // _exchange already transitions to reconnecting.
      }, POLL_MS);
      this.onState(state);
    }

    async _exchange(cmd) {
      const generation = this.generation;
      clearTimeout(this.pollTimer);
      try {
        const state = await this._request(cmd);
        this._check(generation);
        this._publish(state);
        return state;
      } catch (error) {
        const message = explain(error);
        if (generation === this.generation) this._retry(0, message);
        throw new Error(message);
      }
    }

    async send(cmd) {
      if (!Number.isInteger(cmd) || cmd < 0 || cmd > 10) throw new Error('无效的游戏指令。');
      if (!this.online) throw new Error('请先连接开发板。');
      if (this.sending) throw new Error('请等待上一步完成。');
      const generation = this.generation;
      this.sending = true;
      try {
        if (this.poll) await this.poll;
        this._check(generation);
        return await this._exchange(cmd);
      } finally {
        if (generation === this.generation) this.sending = false;
      }
    }

    _close() {
      ++this.generation;
      clearTimeout(this.pollTimer);
      clearTimeout(this.retryTimer);
      this.online = this.sending = false;
      this.poll = null;
      this.cancelSetup?.();
      this.cancelSetup = null;
      this.pending?.reject(new Error('连接已中断。'));
      this.pending = null;
      this.reader?.removeEventListener('characteristicvaluechanged', this.receive);
      this.device?.removeEventListener('gattserverdisconnected', this.lost);
      this.device?.gatt.disconnect();
      this.reader = this.writer = this.device = null;
    }

    // A lost ACK may mean a move already happened. Retry only a fresh poll.
    _retry(attempt, message) {
      if (attempt >= RETRY_MS.length) return this.disconnect(message);
      const device = this.device;
      this._close();
      this.device = device;
      const generation = this.generation;
      this.retryTimer = setTimeout(async () => {
        try {
          await this._open(generation);
        } catch (error) {
          if (generation === this.generation) this._retry(attempt + 1, explain(error));
        }
      }, RETRY_MS[attempt]);
      this.onStatus('reconnecting', '正在重新连接开发板（' + (attempt + 1) + '/' + RETRY_MS.length + '）');
    }

    disconnect(message = '已断开开发板') {
      this._close();
      this.onStatus('offline', message);
    }
  }

  if (typeof window !== 'undefined') window.BoardBLE = BoardBLE;
  if (typeof module !== 'undefined') module.exports = BoardBLE;
})();
