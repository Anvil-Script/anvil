// Line icons on a 24px grid, drawn with the current colour.

const PATHS = {
  file: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z M14 3v5h5',
  'file-plus': 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z M14 3v5h5 M12 11v6 M9 14h6',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  'folder-open': 'M3 7a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v1 M3 7v10a2 2 0 0 0 2 2h12.5a2 2 0 0 0 1.9-1.4l1.9-5.6a1 1 0 0 0-1-1.3H7.4a2 2 0 0 0-1.9 1.4L3 19',
  save: 'M5 3h11l3 3v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M7 3v5h8V3 M7 21v-7h10v7',
  undo: 'M9 14L4 9l5-5 M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  redo: 'M15 14l5-5-5-5 M20 9H9.5a5.5 5.5 0 0 0 0 11H13',
  play: 'M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z',
  stop: 'M6 5h12a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z',
  graph: 'M5 4h5v5H5z M14 15h5v5h-5z M10 6.5h2.5a2 2 0 0 1 2 2V15',
  code: 'M9 7l-5 5 5 5 M15 7l5 5-5 5',
  split: 'M4 5h16v14H4z M12 5v14',
  wand: 'M15 4V2 M15 10V8 M11 6h-2 M21 6h-2 M18.2 3.8l-1.4 1.4 M18.2 8.2l-1.4-1.4 M13 6l-9.5 9.5a1.4 1.4 0 0 0 0 2l2 2a1.4 1.4 0 0 0 2 0L17 10',
  plus: 'M12 5v14 M5 12h14',
  minus: 'M5 12h14',
  fit: 'M4 9V5a1 1 0 0 1 1-1h4 M15 4h4a1 1 0 0 1 1 1v4 M20 15v4a1 1 0 0 1-1 1h-4 M9 20H5a1 1 0 0 1-1-1v-4',
  layout: 'M4 5h6v5H4z M14 5h6v5h-6z M4 14h6v5H4z M14 14h6v5h-6z',
  x: 'M6 6l12 12 M18 6L6 18',
  trash: 'M4 7h16 M10 11v6 M14 11v6 M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12 M9 7V4h6v3',
  'arrow-up': 'M12 19V5 M6 11l6-6 6 6',
  'arrow-down': 'M12 5v14 M6 13l6 6 6-6',
  'chevron-right': 'M9 6l6 6-6 6',
  'chevron-down': 'M6 9l6 6 6-6',
  'chevron-up': 'M6 15l6-6 6 6',
  'arrow-left': 'M19 12H5 M11 6l-6 6 6 6',
  error: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M12 7.5v5.5 M12 16.5v.01',
  warning: 'M10.3 4.3L2.6 17.6a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0z M12 9.5v4 M12 17v.01',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M20 20l-4-4',
  terminal: 'M4 5h16v14H4z M7 9l3 3-3 3 M12 15h5',
  panel: 'M4 5h16v14H4z M4 14h16',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  branch: 'M6 4v10 M18 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4z M6 20a2 2 0 1 0 0-4 2 2 0 0 0 0 4z M18 8a8 8 0 0 1-8 8H6',
  loop: 'M17 2l3 3-3 3 M4 11V9a4 4 0 0 1 4-4h12 M7 22l-3-3 3-3 M20 13v2a4 4 0 0 1-4 4H4',
  match: 'M4 6h5l3 6-3 6H4 M12 12h8 M16 6h4 M16 18h4',
  return: 'M9 10L4 15l5 5 M20 4v7a4 4 0 0 1-4 4H4',
  variable: 'M8 21s-4-3-4-9 4-9 4-9 M16 3s4 3 4 9-4 9-4 9 M9 9l6 6 M15 9l-6 6',
  call: 'M7 4h10 M12 4v16 M7 20h10',
  value: 'M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z',
  note: 'M5 4h14v11l-5 5H5z M14 20v-5h5',
  flag: 'M5 21V4 M5 4h11l-2 4 2 4H5',
  entry: 'M5 12h14 M13 6l6 6-6 6',
  output: 'M4 6h16 M4 12h10 M4 18h7',
  type: 'M4 7l8-4 8 4-8 4z M4 12l8 4 8-4 M4 17l8 4 8-4',
  test: 'M9 3h6 M10 3v6l-5 9a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-9V3',
  more: 'M5 12h.01 M12 12h.01 M19 12h.01',
  copy: 'M9 9h10v12H9z M5 15V4h10',
  clear: 'M4 7h16 M8 12h8 M11 17h2',
  chat: 'M5 4h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-8l-5 4v-4H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z',
  send: 'M12 19V5 M6 11l6-6 6 6',
  sliders: 'M4 7h9 M17 7h3 M15 5v4 M4 17h3 M11 17h9 M9 15v4',
};

const FILLED = new Set(['play', 'stop']);

export function icon(name, extraClass = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `icon${FILLED.has(name) ? ' fill' : ''}${extraClass ? ' ' + extraClass : ''}`);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', PATHS[name] || PATHS.value);
  svg.append(path);
  return svg;
}
