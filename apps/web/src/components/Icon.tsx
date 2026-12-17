// One authored icon set: 24px grid, 1.75 stroke, round caps.
const PATHS = {
  upload: 'M12 16V4m0 0-4.5 4.5M12 4l4.5 4.5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3',
  up: 'M12 19V5m0 0-6 6m6-6 6 6',
  down: 'M12 5v14m0 0-6-6m6 6 6-6',
  remove: 'M6 6l12 12M18 6 6 18',
  download: 'M12 4v12m0 0-4.5-4.5M12 16l4.5-4.5M4 20h16',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3M5.5 11h13v9h-13z',
  check: 'M5 12.5 10 17l9-10',
  left: 'M19 12H5m0 0 6-6m-6 6 6 6',
  right: 'M5 12h14m0 0-6-6m6 6-6 6',
  chevronDown: 'm6 9 6 6 6-6',
  sun: 'M12 3v1.5m0 15V21m9-9h-1.5M4.5 12H3m15.36-6.36-1.06 1.06M6.7 17.3l-1.06 1.06m12.72 0-1.06-1.06M6.7 6.7 5.64 5.64M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0z',
  moon: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z',
  rotateLeft: 'M4 4v5h5M4.6 9A8 8 0 1 1 4 13',
  rotateRight: 'M20 4v5h-5M19.4 9A8 8 0 1 0 20 13',
  trash: 'M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3',
  thumbUp:
    'M7 10v10M7 10H4v10h3m0-10 4-7a2 2 0 0 1 3 2l-1 5h5a2 2 0 0 1 2 2.3l-1.2 6A2 2 0 0 1 16.8 20H7',
  thumbDown:
    'M7 14V4M7 14H4V4h3m0 10 4 7a2 2 0 0 0 3-2l-1-5h5a2 2 0 0 0 2-2.3l-1.2-6A2 2 0 0 0 16.8 4H7',
  alert:
    'M12 8v5m0 3.5v.01M10.3 3.9 2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
  // Edit PDF tools.
  text: 'M5 7V4.5h14V7M12 4.5v15m-3 0h6',
  image: 'M4 5h16v14H4zm0 11 5-5 4 4 2.5-2.5L20 17M15.5 8.5v.01',
  rectangle: 'M4 6h16v12H4z',
  ellipse: 'M3 12a9 6.5 0 1 0 18 0 9 6.5 0 1 0-18 0',
  line: 'M5 19 19 5',
  highlight: 'M4 20h7m3.5-15.5 5 5L11 18H6v-5z',
  calendar: 'M4 6h16v14H4zm0 4h16M8 3.5v4m8-4v4',
  signature: 'M3 16c3 0 4-8 6.5-8S9 16 12 16s3-3.5 5-3.5 1 3.5 4 3.5M3 20h18',
  cover: 'M4 6h16v12H4zm4 0v12m4-12v12m4-12v12',
  redact: 'M4 9.5h16v5H4zM4 5h10M4 19h13',
  textSelect: 'M4 7V5h9v2M8.5 5v14M6.5 19h4M15 10h5m-5 4h5m-5 4h3',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
