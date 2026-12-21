// Older WKWebView versions have the URL constructor but no static canParse.
if (typeof URL.canParse !== "function") {
  Object.defineProperty(URL, "canParse", {
    configurable: true,
    writable: true,
    value(input: string | URL, base?: string | URL): boolean {
      try {
        if (base === undefined) new URL(input);
        else new URL(input, base);
        return true;
      } catch {
        return false;
      }
    },
  });
}
export {};
