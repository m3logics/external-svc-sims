import { CSS } from "./ui";
import {
  renderAdmin,
  renderGotismsInbox,
  renderHome,
  renderPaystationCheckout,
  renderSimInfo,
} from "./generated";

type RenderFn = (it: Record<string, any>) => string;

const withCss =
  (fn: RenderFn) =>
  (it: Record<string, any>): string =>
    fn({ ...it, css: CSS });

/** Eta-rendered pages (precompiled at build time — see scripts/build-views.mjs). */
export const pages = {
  home: withCss(renderHome),
  simInfo: withCss(renderSimInfo),
  paystationCheckout: withCss(renderPaystationCheckout),
  gotismsInbox: withCss(renderGotismsInbox),
  admin: withCss(renderAdmin),
};
