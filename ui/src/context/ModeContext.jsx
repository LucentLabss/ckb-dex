import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

const ModeContext = createContext(null);
const STORAGE_KEY = "lucentdex:trade-mode";
/** How long the switch loader stays up. */
const SWITCH_MS = 3000;
/** When the view underneath changes: once the loader has faded in, so it never flashes. */
const SWAP_VIEW_MS = 300;

function readMode() {
  try {
    return localStorage.getItem(STORAGE_KEY) === "pro" ? "pro" : "simple";
  } catch {
    return "simple";
  }
}

function saveMode(mode) {
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    /* private mode or blocked storage: keep it for this session only */
  }
}

/**
 * Trading UI mode: "simple" (swap card, the default) or "pro" (order book,
 * chart, limit orders). Remembered per browser; storage failures are ignored.
 * Switching shows a short full-screen loader while the view changes beneath it.
 */
export function ModeProvider({ children }) {
  const [mode, setModeState] = useState(readMode);
  const [switchingTo, setSwitchingTo] = useState(null);
  const timers = useRef([]);

  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const setMode = useCallback(
    (next) => {
      if (next === mode || switchingTo) return;
      setSwitchingTo(next);
      timers.current = [
        setTimeout(() => {
          setModeState(next);
          saveMode(next);
          window.scrollTo({ top: 0 });
        }, SWAP_VIEW_MS),
        setTimeout(() => setSwitchingTo(null), SWITCH_MS),
      ];
    },
    [mode, switchingTo]
  );

  const value = useMemo(
    () => ({
      mode,
      isPro: mode === "pro",
      switching: Boolean(switchingTo),
      setMode,
      toggle: () => setMode(mode === "pro" ? "simple" : "pro"),
    }),
    [mode, switchingTo, setMode]
  );

  return (
    <ModeContext.Provider value={value}>
      {children}
      {switchingTo && <ModeSwitchLoader to={switchingTo} />}
    </ModeContext.Provider>
  );
}

function ModeSwitchLoader({ to }) {
  const label = to === "pro" ? "Pro" : "Simple";
  return createPortal(
    <div className="mode-loader" role="status" aria-live="polite" style={{ "--switch-ms": `${SWITCH_MS}ms` }}>
      <div className="mode-loader-inner">
        <div className="mode-loader-mark" aria-hidden="true">
          <span className="mode-loader-ring" />
          <img src="/logo.png" alt="" width="34" height="34" />
        </div>
        <p>
          Switching to <b>{label}</b> mode
        </p>
        <small>{to === "pro" ? "Order book, chart and limit orders" : "Just pick an amount and swap"}</small>
        <div className="mode-loader-bar" aria-hidden="true">
          <span />
        </div>
      </div>
    </div>,
    document.body
  );
}

export function useTradeMode() {
  const ctx = useContext(ModeContext);
  if (!ctx) throw new Error("useTradeMode must be used inside <ModeProvider>");
  return ctx;
}
