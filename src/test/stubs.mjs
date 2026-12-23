// Stands in for Tauri and the terminal in tests. A test sets `globalThis.__invoke`
// (the backend) and, where tabs are opened, `globalThis.__open`.
export class Channel {
  onmessage() {}
}
export const invoke = (...args) => globalThis.__invoke(...args);
export const listen = async () => () => {};
export const openTerminalSession = (...args) => globalThis.__open(...args);
export const isPermissionGranted = async () => true;
export const requestPermission = async () => "granted";
export const sendNotification = (note) => globalThis.__notifications.push(note);
