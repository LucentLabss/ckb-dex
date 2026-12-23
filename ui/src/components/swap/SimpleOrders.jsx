import { useWallet } from "../../context/WalletContext.jsx";
import { fmtNum, fmtPriceAuto } from "../../utils/format.js";

/** Completed swaps listed (the list scrolls inside the card). */
const COMPLETED_SHOWN = 50;

/** What an order in progress is doing, in plain words. */
function pendingState(order) {
  if (order.cancelling) return { text: "Cancelling…", busy: true };
  if (order.pending || order.rawStatus === "DISCOVERED")
    return { text: "Confirming on the network…", busy: true };
  if (order.rawStatus === "LIVE")
    return { text: "Waiting for someone to match it", busy: false };
  return { text: "Matched, finishing up…", busy: true };
}

/** How a finished order ended, in plain words. */
function completedState(order) {
  switch (order.rawStatus) {
    case "FILLED":
      return { text: order.side === "Buy" ? "Bought" : "Sold", tone: "ok" };
    case "CANCELED":
    case "CANCELLED":
      return { text: "Cancelled", tone: "muted" };
    default:
      return { text: "Didn't go through", tone: "bad" };
  }
}

function timeAgo(date) {
  const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function Summary({ order, symbol, decimals, verb }) {
  return (
    <div className="so-main">
      <b>
        {verb} {fmtNum(order.amount, decimals)} {symbol}
      </b>
      <small>for {fmtPriceAuto(order.total)} CKB</small>
    </div>
  );
}

/**
 * Simple-mode list of the wallet's swaps: what is still pending and what has
 * finished, without the order-book vocabulary of Pro mode.
 */
export default function SimpleOrders({ open, history, onCancel }) {
  const { connected, token } = useWallet();

  const symbol = token?.symbol ?? "LUCL";
  const decimals = token?.decimals ?? 0;
  const done = history.slice(0, COMPLETED_SHOWN);

  if (!connected) {
    return (
      <section className="card so" aria-labelledby="so-title">
        <h2 id="so-title">Your swaps</h2>
        <p className="so-empty">Connect your wallet to see your swaps here.</p>
      </section>
    );
  }

  return (
    <section className="card so" aria-labelledby="so-title">
      <h2 id="so-title">Your swaps</h2>

      <div className="so-scroll">
        <div className="so-group">
          <h3>
            Pending{" "}
            {open.length > 0 && <span className="so-count">{open.length}</span>}
          </h3>
          {open.length === 0 ? (
            <p className="so-empty">Nothing waiting right now.</p>
          ) : (
            <ul>
              {open.map((order) => {
                const state = pendingState(order);
                return (
                  <li
                    key={order.id}
                    className={`so-row ${order.side === "Buy" ? "buy" : "sell"}`}
                  >
                    <Summary
                      order={order}
                      symbol={symbol}
                      decimals={decimals}
                      verb={order.side === "Buy" ? "Buying" : "Selling"}
                    />
                    <div className="so-side">
                      <span className={`so-state ${state.busy ? "busy" : ""}`}>
                        {state.busy && (
                          <span className="spinner" aria-hidden="true" />
                        )}
                        {state.text}
                      </span>
                      {order.cancellable && !order.cancelling && (
                        <button
                          type="button"
                          className="so-cancel"
                          onClick={() => onCancel(order)}
                          title="Cancel and get your funds back"
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="so-group">
          <h3>Completed</h3>
          {history.length === 0 ? (
            <p className="so-empty">Finished swaps will show up here.</p>
          ) : (
            <ul>
              {done.map((order) => {
                const state = completedState(order);
                const finished = state.tone === "ok";
                return (
                  <li key={order.id} className={`so-row ${state.tone}`}>
                    {finished ? (
                      <Summary
                        order={order}
                        symbol={symbol}
                        decimals={decimals}
                        verb={state.text}
                      />
                    ) : (
                      <div className="so-main">
                        <b>
                          {order.side === "Buy" ? "Buy" : "Sell"}{" "}
                          {fmtNum(order.amount, decimals)} {symbol}
                        </b>
                        <small>{state.text}</small>
                      </div>
                    )}
                    <div className="so-side">
                      {finished && <span className="so-state ok">✓ Done</span>}
                      <small className="so-time">{timeAgo(order.time)}</small>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
