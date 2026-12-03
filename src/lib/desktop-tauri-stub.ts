/**
 * Stand-in for @tauri-apps imports during the browser build.
 * The browser bundle never calls these. The desktop build uses the real packages.
 */

export function save(): Promise<null> {
  return Promise.resolve(null);
}

export function check(): Promise<null> {
  return Promise.resolve(null);
}

export function relaunch(): Promise<void> {
  return Promise.resolve();
}

export function invoke(): Promise<never> {
  return Promise.reject(new Error("Quill desktop APIs are not in the web build."));
}

export function listen(): Promise<() => void> {
  return Promise.resolve(() => {});
}

export function getCurrentWebview() {
  return {
    onDragDropEvent(): Promise<() => void> {
      return Promise.resolve(() => {});
    },
  };
}

export function getCurrentWindow() {
  return {
    destroy(): Promise<void> {
      return Promise.resolve();
    },
    onCloseRequested(
      _handler: (event: { preventDefault: () => void }) => void,
    ): Promise<() => void> {
      return Promise.resolve(() => {});
    },
  };
}
