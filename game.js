// Local practice uses the same commands and snapshots as BoardBLE.
(() => {
  'use strict';
  const GOAL = '123456780';
  const HISTORY = 32;
  const NEIGHBORS = [
    [1, 3], [2, 4, 0], [5, 1],
    [0, 4, 6], [1, 5, 7, 3], [2, 8, 4],
    [3, 7], [4, 8, 6], [5, 7]
  ];

  class LocalGame {
    constructor() {
      this._reset([1, 2, 3, 4, 0, 6, 7, 5, 8]);
    }

    _reset(board) {
      this.current = { board, valid: 0, invalid: 0, lastInvalid: false };
      this.history = new Array(HISTORY);
      this.cursor = this.past = this.future = 0;
      return this._snapshot();
    }

    _snapshot(undo = false) {
      const { board, valid, invalid, lastInvalid } = this.current;
      let hint = 0;
      for (const i of NEIGHBORS[board.indexOf(0)]) hint |= 1 << (8 - board[i]);
      this.state = {
        board: board.slice(), filled: 9, phase: board.join('') === GOAL ? 2 : 1,
        valid, invalid, canRedo: this.future > 0, canUndo: this.past > 0,
        solvable: true, moveError: !undo && lastInvalid, initError: false, hint, demo: false
      };
      return this.state;
    }

    send(cmd) {
      if (!Number.isInteger(cmd) || cmd < 0 || cmd > 10) throw new Error('无效的游戏指令。');
      if (cmd === 0) return this.state;
      if (cmd === 9 || cmd === 10) {
        const undo = cmd === 9;
        if (undo ? !this.past : !this.future) return this.state;
        // Exchange snapshots at the cursor, including which attempts failed
        // even when the visible error was cleared or the counter was full.
        const slot = undo ? (this.cursor + HISTORY - 1) % HISTORY : this.cursor;
        [this.current, this.history[slot]] = [this.history[slot], this.current];
        this.cursor = undo ? slot : (slot + 1) % HISTORY;
        this.past += undo ? -1 : 1;
        this.future += undo ? 1 : -1;
        return this._snapshot(undo);
      }
      if (this.state.phase !== 1) return this.state;

      this.history[this.cursor] = this.current;
      this.cursor = (this.cursor + 1) % HISTORY;
      this.past = Math.min(HISTORY, this.past + 1);
      this.future = 0;
      const { board, valid, invalid } = this.current;
      const blank = board.indexOf(0);
      const target = board.indexOf(cmd);
      if (NEIGHBORS[blank].includes(target)) {
        const next = board.slice();
        next[blank] = cmd;
        next[target] = 0;
        this.current = { board: next, valid: Math.min(valid + 1, 15), invalid, lastInvalid: false };
      } else {
        this.current = { board, valid, invalid: Math.min(invalid + 1, 15), lastInvalid: true };
      }
      return this._snapshot();
    }

    shuffle() {
      const board = Array.from(GOAL, Number);
      let blank = 8;
      let previous = -1;
      // Each slide changes the blank's checkerboard color. After 15 slides
      // from the goal it cannot be back on the goal square.
      for (let step = 0; step < 15; ++step) {
        const choices = NEIGHBORS[blank].filter(i => i !== previous);
        const target = choices[Math.floor(Math.random() * choices.length)];
        board[blank] = board[target];
        board[target] = 0;
        previous = blank;
        blank = target;
      }
      return this._reset(board);
    }
  }

  if (typeof window !== 'undefined') window.LocalGame = LocalGame;
  if (typeof module !== 'undefined') module.exports = LocalGame;
})();
