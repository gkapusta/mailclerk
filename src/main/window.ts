import {
  BrowserWindow,
  Menu,
  shell,
  nativeTheme,
  app,
  type MenuItemConstructorOptions,
} from "electron";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { is } from "@electron-toolkit/utils";
import { getConfig } from "./ipc/settings.ipc";
import { createLogger } from "./services/logger";

const log = createLogger("window");

// __dirname is undefined in ESM. After the @anthropic-ai/claude-agent-sdk
// 0.3.x upgrade, electron-vite emits the main bundle as ESM, so we resolve
// the directory portably from import.meta.url.
const __dirname = dirname(fileURLToPath(import.meta.url));

export function getIconPath(): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, "icon.png");
  }
  return join(__dirname, "../../resources/icon.png");
}

let mainWindow: BrowserWindow | null = null;

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

// Email bodies are untrusted HTML. shell.openExternal launches whatever app
// handles the scheme, so only web and mail links are handed to the OS.
const OPENABLE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

// The URL itself is never logged: an email link can carry a tracking id.
function openExternally(url: string): void {
  const protocol = parseUrl(url)?.protocol;
  if (!protocol || !OPENABLE_PROTOCOLS.has(protocol)) {
    log.warn({ protocol: protocol ?? "unparseable" }, "[Window] Refused to open a non-web link");
    return;
  }
  shell.openExternal(url);
}

// Navigations the app performs on itself: the packaged renderer (file://), the
// Vite dev server, and the blank/srcdoc documents its iframes load. Anything
// else is content trying to leave the app.
function isAppNavigation(url: string): boolean {
  if (url === "about:blank" || url.startsWith("about:srcdoc")) return true;
  const parsed = parseUrl(url);
  if (!parsed) return false;
  const devServerUrl = process.env["ELECTRON_RENDERER_URL"];
  if (is.dev && devServerUrl) return parsed.origin === new URL(devServerUrl).origin;
  return parsed.protocol === "file:";
}

// Resolve initial background color from persisted theme to prevent white flash
function getInitialBackgroundColor(): string {
  try {
    const config = getConfig();
    const theme = config.theme || "system";
    const isDark = theme === "dark" || (theme === "system" && nativeTheme.shouldUseDarkColors);
    return isDark ? "#111827" : "#f3f4f6"; // gray-900 / gray-100
  } catch {
    return "#f3f4f6"; // default to light
  }
}

export function createWindow(): BrowserWindow {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 15, y: 15 },
    backgroundColor: getInitialBackgroundColor(),
    icon: getIconPath(),
    webPreferences: {
      preload: join(__dirname, "../preload/index.mjs"),
      sandbox: false, // ESM preload requires sandbox disabled
      contextIsolation: true,
      nodeIntegration: false,
      // Allow loading external images in emails
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  mainWindow.on("ready-to-show", () => {
    mainWindow?.show();
  });

  // Intercept keyboard shortcuts before they reach the page.
  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;

    // Cmd/Ctrl+F → open find bar
    const isFindModifier = process.platform === "darwin" ? input.meta : input.control;
    if (input.key === "f" && isFindModifier) {
      event.preventDefault();
      mainWindow?.webContents.send("find:open");
      return;
    }

    // Enter cycling is handled in the renderer (FindBar.tsx window-level
    // keydown listener) — before-input-event doesn't reliably fire for all
    // input methods (e.g. CDP key injection).
  });

  // Every link in an email opens outside the app. Plain links reach the
  // window-open handler via the body iframe's <base target="_blank">. Anything
  // that navigates the window or a frame instead (a redirect, a stray target)
  // lands in will-frame-navigate and is opened externally as well.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternally(url);
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-frame-navigate", (details) => {
    if (isAppNavigation(details.url)) return;
    details.preventDefault();
    openExternally(details.url);
  });

  // A link's text can claim any destination, so show the real one the way a
  // browser's status bubble does. Chromium reports hovers in every frame,
  // email-body iframes included, with the href resolved and any lookalike
  // Unicode host in its punycode (xn--) form.
  mainWindow.webContents.on("update-target-url", (_event, url) => {
    mainWindow?.webContents.send("link:hover", url);
  });

  // Electron shows no right-click menu by default. Offer spelling
  // suggestions first, like native apps, then the usual edit actions.
  mainWindow.webContents.on("context-menu", (_event, params) => {
    const contents = mainWindow?.webContents;
    if (!contents) return;
    const items: MenuItemConstructorOptions[] = [];
    if (params.misspelledWord) {
      if (params.dictionarySuggestions.length === 0) {
        items.push({ label: "No Guesses Found", enabled: false });
      }
      for (const suggestion of params.dictionarySuggestions) {
        items.push({ label: suggestion, click: () => contents.replaceMisspelling(suggestion) });
      }
      items.push(
        { type: "separator" },
        {
          label: "Learn Spelling",
          click: () => contents.session.addWordToSpellCheckerDictionary(params.misspelledWord),
        },
        { type: "separator" },
      );
    }
    if (params.isEditable) {
      items.push(
        { role: "cut", enabled: params.editFlags.canCut },
        { role: "copy", enabled: params.editFlags.canCopy },
        { role: "paste", enabled: params.editFlags.canPaste },
        { type: "separator" },
        { role: "selectAll" },
      );
    } else if (params.selectionText.trim()) {
      items.push({ role: "copy" });
    }
    if (items.length > 0) Menu.buildFromTemplate(items).popup();
  });

  // HMR for renderer base on electron-vite cli
  if (is.dev && process.env["ELECTRON_RENDERER_URL"]) {
    mainWindow.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
  }

  return mainWindow;
}
