import Studio from "./studio";
import { checkoutConfig, paymentMode } from "./lib/server";

export default function Home() {
  return <Studio livePayments={paymentMode() === true} checkoutAvailable={checkoutConfig() !== null} />;
}
