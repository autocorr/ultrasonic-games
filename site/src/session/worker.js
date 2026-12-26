// SPDX-License-Identifier: GPL-3.0-or-later
// The modem worker: a Station, wired to the page and to the audio worklet. client.js is the other end.
//
// Besides the station's own messages:
// In:  {type:'port', port}   the worklet's port: audio goes through it directly
//      {type:'relay'}        forget that port: the page passes audio on
// Out: {type:'up'}           started
//      {type:'wired'}        the first message arrived through the port
//      {type:'crash', detail}

import { Station } from './station.js';

const random = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;

let port = null;
let wired = false;

const station = new Station({
  random,
  // Without a port the page relays, so 'play' goes there too.
  emit: (message) => (message.type === 'play' && port ? port : self).postMessage(message),
});

self.onmessage = ({ data }) => {
  if (data.type === 'port') {
    port = data.port;
    port.onmessage = (event) => {
      if (!wired) self.postMessage({ type: 'wired' });
      wired = true;
      station.receive(event.data);
    };
  } else if (data.type === 'relay') {
    port?.close();
    port = null;
  } else {
    station.receive(data);
  }
};

const crash = (event, error) => {
  event.preventDefault();
  self.postMessage({ type: 'crash', detail: String(error?.message || error) });
};
self.addEventListener('error', (event) => crash(event, event.message));
self.addEventListener('unhandledrejection', (event) => crash(event, event.reason));

self.postMessage({ type: 'up' });
