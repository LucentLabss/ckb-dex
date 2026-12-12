import { useCallback, useEffect, useState } from "react";
import { useWallet } from "../../context/WalletContext.jsx";
import { useMarket } from "../../context/MarketContext.jsx";
import { useOrderForm } from "../../hooks/useOrderForm.js";
import { baseForQuote } from "../../utils/orders.js";
import { fmtCkb, fmtNum, fmtPriceAuto, fmtUnits } from "../../utils/format.js";

const DECIMAL_INPUT = /^\d*\.?\d*$/;

/** Token amount as an input string, rounded to the token's decimals (down for buys, up for sells). */
function toBaseInput(base, decimals, roundUp) {
  const f = 10 ** decimals;
  const scaled = roundUp ? Math.ceil(base * f - 1e-9) : Math.floor(base * f + 1e-9);
  const s = (scaled / f).toFixed(decimals);
  // Trim trailing zeros of the fraction only: "10" stays "10", "5.50" becomes "5.5".
  return decimals > 0 ? s.replace(/\.?0+$/, "") : s;
}

/**
 * Simple-mode swap card: "You pay" / "You receive" with a flip button. Either
 * field can be typed into; the other is filled from the live order book. It
 * drives the same market-order form as Pro mode, so review, signing and
 * validation are shared. An amount bigger than the book isn't refused: the
 * order fills what it can now and the rest waits in the book until matched.
 */
export default function SwapCard({ onReview, onDraftReady, onShowPro }) {
  const { connected, connect, token, balance, tokenBalance } = useWallet();
  const { status, asks, bids, bestAsk, bestBid } = useMarket();

  // Clear our own inputs whenever the shared form resets after an order is placed.
  const [text, setText] = useState("");
  const review = useCallback(
    (draft, reset) =>
      onReview(draft, () => {
        reset();
        setText("");
      }),
    [onReview]
  );
  const form = useOrderForm({ onReview: review, onDraftReady, allowResting: true });
  const { side, setSide, quote, restPrice, shortfall, values, setField, invalid, submit } = form;
  // Which box the user typed into; the other one is derived.
  const [edited, setEdited] = useState("pay");

  const symbol = token?.symbol ?? "LUCL";
  const decimals = token?.decimals ?? 0;
  const isBuy = side === "buy";
  const payAsset = isBuy ? "CKB" : symbol;
  const receiveAsset = isBuy ? symbol : "CKB";
  // The typed value is a token amount when it sits in the token's box.
  const typedIsToken = (edited === "pay") !== isBuy;

  const unavailable = status !== "live" || !token;

  // Token amount for the order, from whichever box was typed into.
  let baseText = "";
  let short = false;
  const typed = Number(text);
  const typedValid = text.trim() !== "" && Number.isFinite(typed) && typed > 0;
  if (typedValid) {
    if (typedIsToken) {
      // "5." and "5.0" mean 5; the order form rejects decimals the token doesn't have.
      baseText = text.trim().replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
    } else {
      const inv = baseForQuote({ side, ckb: typed, asks, bids, restPrice });
      short = inv.short;
      baseText = inv.base > 0 ? toBaseInput(inv.base, decimals, !isBuy) : "";
    }
  }

  /**
   * Why a valid amount can't be quoted: "liquidity" (no orders and no price to
   * rest at, so nothing to price the order with),
   * "tooSmall" (rounds to zero tokens) or "tooPrecise" (more decimals than the
   * token has). Nothing while the market itself is unavailable; the button says so.
   */
  let problem = null;
  if (typedValid && !unavailable) {
    if (typedIsToken && (baseText.split(".")[1] ?? "").length > decimals) problem = "tooPrecise";
    else if (short || (baseText && quote?.error)) problem = "liquidity";
    else if (!baseText) problem = "tooSmall";
  }

  useEffect(() => {
    if (baseText !== values.amount) setField("amount")({ target: { value: baseText } });
    // setField is recreated each render; only the derived amount matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseText, values.amount]);

  const quoted = Boolean(baseText) && !problem && quote && !quote.error && !short;
  const derived = !quoted ? "" : typedIsToken ? fmtNum(quote.total, 4) : fmtNum(Number(baseText), decimals);
  const payValue = edited === "pay" ? text : derived;
  const receiveValue = edited === "receive" ? text : derived;

  const best = isBuy ? bestAsk : bestBid;
  const insufficient = quoted && Boolean(shortfall);
  // Part (or all) of the order will wait in the book for a counter-order.
  const resting = quoted && quote.rest > 0;
  // A partial fill must be at least a quarter of the order (the order's minFill), or nothing fills now.
  const startsNow = resting && quote.fillNow > 0 && quote.fillNow >= Number(baseText) / 4;

  const onType = (box) => (e) => {
    // A derived box shows "≈ 1,234.5"; editing it starts from the plain number.
    const raw = box === edited ? e.target.value : e.target.value.replace(/[≈\s,]/g, "");
    const v = raw.replace(",", ".");
    if (!DECIMAL_INPUT.test(v)) return;
    setEdited(box);
    setText(v);
  };

  /** Swap direction; the typed number stays with its asset, as in most swap UIs. */
  const flip = () => {
    setSide(isBuy ? "sell" : "buy");
    setEdited(edited === "pay" ? "receive" : "pay");
  };

  const maxToken = () => {
    if (tokenBalance === null || !token) return;
    setEdited("pay");
    setText(fmtUnits(tokenBalance, decimals, decimals).replace(/,/g, ""));
  };

  const balanceOf = (asset) =>
    !connected
      ? null
      : asset === "CKB"
        ? balance !== null && fmtCkb(balance)
        : tokenBalance !== null && `${fmtUnits(tokenBalance, decimals)} ${symbol}`;

  /**
   * Most the book can fill right now, as a token input string ("" if none),
   * offered when part of the order would wait. Capped at the wallet's balance
   * when selling so the suggestion is one the user can afford.
   */
  const maxFillable = (() => {
    if (!resting || !quote.fillNow) return "";
    let base = quote.fillNow;
    if (!isBuy && tokenBalance !== null) base = Math.min(base, Number(fmtUnits(tokenBalance, decimals, decimals).replace(/,/g, "")));
    const str = base > 0 ? toBaseInput(base, decimals, false) : "";
    return Number(str) > 0 ? str : "";
  })();

  /** Puts the fillable amount in the token box so the quote, price and balance checks all rerun. */
  const fillMaxAvailable = () => {
    setEdited(isBuy ? "receive" : "pay");
    setText(maxFillable);
  };

  // CKB that buys (or sells for) the smallest unit of the token.
  const minCkb = best !== null ? best / 10 ** decimals : null;
  const problemText = {
    liquidity: `No one is trading ${symbol} yet, so there's no price to swap at. Place a limit order in Pro mode.`,
    tooSmall:
      minCkb !== null
        ? `Amount too small. Enter at least ${fmtPriceAuto(minCkb)} CKB.`
        : "Amount too small. Enter a larger amount.",
    tooPrecise: decimals
      ? `${symbol} allows at most ${decimals} decimal places.`
      : `${symbol} can't be split. Enter a whole number.`,
  }[problem];

  const cta = !connected
    ? null
    : unavailable
      ? "Market unavailable"
      : !typedValid
        ? "Enter an amount"
        : problem === "liquidity"
          ? "No price yet"
          : problem
            ? "Enter a valid amount"
            : resting
              ? `Place ${isBuy ? "buy" : "sell"} order`
              : `Swap ${payAsset} for ${receiveAsset}`;

  return (
    <section className="card swap" aria-labelledby="swap-title">
      <header className="swap-h">
        <h1 id="swap-title">Swap</h1>
        <button type="button" className="swap-pro-link" onClick={onShowPro}>
          Need limit orders? Pro mode →
        </button>
      </header>

      <form onSubmit={submit} className="swap-form">
        <AmountBox
          label="You pay"
          asset={payAsset}
          value={payValue}
          onChange={onType("pay")}
          balance={balanceOf(payAsset)}
          onMax={!isBuy && connected ? maxToken : null}
          invalid={insufficient || (invalid === "amount" && edited === "pay")}
          derived={edited !== "pay"}
        />

        <button type="button" className="swap-flip" onClick={flip} aria-label={`Switch to ${isBuy ? "selling" : "buying"} ${symbol}`}>
          ↓↑
        </button>

        <AmountBox
          label="You receive"
          asset={receiveAsset}
          value={receiveValue}
          onChange={onType("receive")}
          balance={balanceOf(receiveAsset)}
          invalid={invalid === "amount" && edited === "receive"}
          derived={edited !== "receive"}
        />

        <dl className="swap-details" aria-live="polite">
          <div>
            <dt>Rate</dt>
            <dd>
              {quoted
                ? `1 ${symbol} ≈ ${fmtPriceAuto(quote.avgPrice)} CKB`
                : best !== null
                  ? `1 ${symbol} ≈ ${fmtPriceAuto(best)} CKB`
                  : "—"}
            </dd>
          </div>
          {quoted && (
            <>
              <div>
                <dt>Max slippage</dt>
                <dd>{fmtNum(quote.slippage * 100, 2)}%</dd>
              </div>
            </>
          )}
          {problemText && (
            <p className="swap-warn" role="alert">
              {problemText}
            </p>
          )}
          {resting && (
            <div className="swap-pending">
              <p>
                {startsNow
                  ? `${fmtNum(quote.fillNow, decimals)} ${symbol} can fill now. The other ${fmtNum(quote.rest, decimals)} ${symbol} will wait in the order book until a ${isBuy ? "seller" : "buyer"} matches it.`
                  : `There aren't enough ${isBuy ? "sellers" : "buyers"} right now. Your order will wait in the order book until it can be filled.`}
              </p>
              <small>
                Not filled within 7 days? Your funds are returned automatically. You can also cancel it anytime in Pro mode.
              </small>
              {maxFillable && (
                <button type="button" className="swap-fill-max" onClick={fillMaxAvailable}>
                  {isBuy
                    ? `Only buy the ${fmtNum(Number(maxFillable), decimals)} ${symbol} available now`
                    : `Only sell the ${fmtNum(Number(maxFillable), decimals)} ${symbol} buyers want now`}
                </button>
              )}
            </div>
          )}
        </dl>

        {connected ? (
          <button type="submit" className="cta go swap-cta" disabled={unavailable || !quoted || insufficient}>
            {cta}
          </button>
        ) : (
          <button type="button" className="cta go swap-cta" onClick={connect}>
            Connect Wallet
          </button>
        )}
        {insufficient && (
          <p className="swap-insufficient" role="alert">
            Insufficient {payAsset} balance
            {isBuy && shortfall.requiredCkb !== null && (
              <> · needs {fmtCkb(shortfall.requiredCkb)} incl. refundable deposits</>
            )}
          </p>
        )}
        {connected && isBuy && quoted && !insufficient && (
          <p className="swap-note">
            ⓘ Buying also holds a refundable CKB deposit for the order. You'll see the exact amount before you confirm.
          </p>
        )}
      </form>
    </section>
  );
}

function AmountBox({ label, asset, value, onChange, balance, onMax, invalid, derived }) {
  return (
    <div className={`swap-box ${invalid ? "invalid" : ""}`}>
      <div className="swap-box-top">
        <label htmlFor={`swap-${label}`}>{label}</label>
        {balance && (
          <span className="swap-bal">
            Balance: {balance}
            {onMax && (
              <button type="button" onClick={onMax}>
                Max
              </button>
            )}
          </span>
        )}
      </div>
      <div className="swap-box-main">
        <input
          id={`swap-${label}`}
          inputMode="decimal"
          autoComplete="off"
          placeholder="0"
          value={derived && value ? `≈ ${value}` : value}
          onChange={onChange}
          onFocus={(e) => derived && value && e.target.select()}
          aria-invalid={invalid || undefined}
        />
        <span className="swap-asset">
          <span className={`swap-coin ${asset === "CKB" ? "ckb" : "tok"}`} aria-hidden="true">
            {asset[0]}
          </span>
          {asset}
        </span>
      </div>
    </div>
  );
}
