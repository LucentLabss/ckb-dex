import { useCallback, useState } from "react";
import PairBar from "../components/trade/PairBar.jsx";
import OrderBook from "../components/trade/OrderBook.jsx";
import ChartCard from "../components/trade/ChartCard.jsx";
import OrderPanel from "../components/trade/OrderPanel.jsx";
import OpenOrders from "../components/trade/OpenOrders.jsx";
import OrderConfirmModal from "../components/trade/OrderConfirmModal.jsx";
import SwapCard from "../components/swap/SwapCard.jsx";
import { useTradeMode } from "../context/ModeContext.jsx";
import { useOrders } from "../hooks/useOrders.js";

export default function TradePage() {
  const { open, history, loadError, prebuildOrder, prepareOrder, placeOrder, cancelOrder } = useOrders();
  const { isPro, setMode } = useTradeMode();
  const [review, setReview] = useState(null); // { draft, resetForm }
  const [priceRequest, setPriceRequest] = useState(null);
  const pickPrice = useCallback((price) => setPriceRequest({ price }), []);

  const startReview = useCallback((draft, resetForm) => setReview({ draft, resetForm }), []);
  const closeReview = useCallback(() => setReview(null), []);

  const confirm = useCallback(
    async (draft, prepared, onStage) => {
      await placeOrder(draft, prepared, onStage);
      review?.resetForm();
      setReview(null);
    },
    [placeOrder, review]
  );

  const confirmModal = review && (
    <OrderConfirmModal
      draft={review.draft}
      onPrepare={prepareOrder}
      onConfirm={confirm}
      onClose={closeReview}
    />
  );

  if (!isPro) {
    return (
      <main className="swap-page">
        <SwapCard onReview={startReview} onDraftReady={prebuildOrder} onShowPro={() => setMode("pro")} />
        {open.length > 0 && (
          <p className="swap-open">
            You have {open.length} order{open.length === 1 ? "" : "s"} waiting to fill.{" "}
            <button type="button" onClick={() => setMode("pro")}>
              View or cancel in Pro mode
            </button>
          </p>
        )}
        {confirmModal}
      </main>
    );
  }

  return (
    <main className="trade-grid">
      <PairBar />
      <OrderPanel onReview={startReview} onDraftReady={prebuildOrder} priceRequest={priceRequest} />
      <OrderBook onPickPrice={pickPrice} />
      <ChartCard />
      <OpenOrders open={open} history={history} error={loadError} onCancel={cancelOrder} />
      {confirmModal}
    </main>
  );
}
