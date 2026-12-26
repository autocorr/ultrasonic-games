// SPDX-License-Identifier: GPL-3.0-or-later
// Audio I/O processor: capture and timed playback on one sample counter (currentFrame).
// Self-contained on purpose: no imports.
//
// In:  {type:'play', id, at, samples}   samples[0] is played at sample `at`, or not at all
//      {type:'stop'}
//      {type:'connect', port}           a second port (the modem worker's): it gets all of the below too,
//                                       and may send 'play'; 'played' goes back to the port that asked
// Out: {type:'capture', start, samples} 1024-sample blocks of input channel 0
//      {type:'played', id, late}        sent when playback starts, or when it was too late
//      {type:'gap', at, length}         the counter jumped: rendering was skipped

const CAPTURE_BLOCK = 1024;

class AudioIoProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.block = new Float32Array(CAPTURE_BLOCK);
    this.fill = 0;
    this.blockStart = 0;
    this.expected = null;
    this.stopped = false;
    this.extra = null;
    this.port.onmessage = (event) => this.onMessage(event.data);
  }

  onMessage(message, from = this.port) {
    if (message.type === 'play') {
      this.queue.push({ id: message.id, at: message.at, samples: message.samples, from, started: false });
    } else if (message.type === 'connect') {
      const { port } = message;
      this.extra = port;
      port.onmessage = (event) => this.onMessage(event.data, port);
    } else if (message.type === 'stop') {
      this.queue = [];
      this.stopped = true;
    }
  }

  flush() {
    if (this.fill === 0) return;
    const samples = this.fill === CAPTURE_BLOCK ? this.block : this.block.slice(0, this.fill);
    const message = { type: 'capture', start: this.blockStart, samples };
    // The second port takes a copy (no transfer list), before the buffer is given away.
    if (this.extra) this.extra.postMessage(message);
    this.port.postMessage(message, [samples.buffer]);
    this.block = new Float32Array(CAPTURE_BLOCK);
    this.fill = 0;
  }

  process(inputs, outputs) {
    if (this.stopped) return false;
    const frame = currentFrame;
    const out = outputs[0] && outputs[0][0];
    // A disconnected or inactive input has no channels: record silence so the counter stays contiguous.
    const input = inputs[0] && inputs[0][0];
    const length = out ? out.length : input ? input.length : 128;

    if (this.expected !== null && frame !== this.expected) {
      this.flush();
      const gap = { type: 'gap', at: this.expected, length: frame - this.expected };
      if (this.extra) this.extra.postMessage(gap);
      this.port.postMessage(gap);
    }
    this.expected = frame + length;

    for (let i = 0; i < length; i++) {
      if (this.fill === 0) this.blockStart = frame + i;
      this.block[this.fill++] = input ? input[i] : 0;
      if (this.fill === CAPTURE_BLOCK) this.flush();
    }

    if (out) {
      out.fill(0);
      this.mix(out, frame);
      for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(out);
    }
    return true;
  }

  mix(out, frame) {
    const end = frame + out.length;
    let kept = 0;
    for (const item of this.queue) {
      // Lateness is decided here, against the block actually being rendered, so it is exact.
      if (!item.started) {
        if (item.at < frame) {
          item.from.postMessage({ type: 'played', id: item.id, late: true });
          continue;
        }
        if (item.at >= end) {
          this.queue[kept++] = item;
          continue;
        }
        item.started = true;
        item.from.postMessage({ type: 'played', id: item.id, late: false });
      }
      const from = Math.max(frame, item.at);
      const to = Math.min(end, item.at + item.samples.length);
      for (let t = from; t < to; t++) {
        const sum = out[t - frame] + item.samples[t - item.at];
        out[t - frame] = sum > 1 ? 1 : sum < -1 ? -1 : sum;
      }
      if (item.at + item.samples.length > end) this.queue[kept++] = item;
    }
    this.queue.length = kept;
  }
}

registerProcessor('ug-audio-io', AudioIoProcessor);
