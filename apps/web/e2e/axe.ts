// AxeBuilder that is safe to run in Playwright's Firefox (use it instead of @axe-core/playwright).
//
// Firefox before 163 crashes the page process when an ARIA element reflection property
// (ariaLabelledByElements, ariaDescribedByElements, ...) is read on the same element from two JS
// worlds (https://bugzilla.mozilla.org/show_bug.cgi?id=2090055). Playwright's getByRole reads
// ariaLabelledByElements from its isolated world; axe-core 4.14 then reads it from the page and the
// tab dies. Playwright 1.65 ships Firefox 159.
//
// Workaround, Firefox only: just before the scan, the page's own getters for these properties return
// null. axe treats null as "not set" and reads the aria-* attributes instead, which gives the same
// verdicts here because the app only uses attributes, never element reflection. Playwright's
// isolated world still sees the native getters. Remove this once Playwright ships Firefox 163+.
import Base from '@axe-core/playwright';
import type { Page } from '@playwright/test';

type Params = ConstructorParameters<typeof Base>[0];

const REFLECTED = [
  'ariaLabelledByElements',
  'ariaDescribedByElements',
  'ariaControlsElements',
  'ariaOwnsElements',
  'ariaFlowToElements',
  'ariaDetailsElements',
  'ariaErrorMessageElements',
];

async function hideElementReflection(page: Page) {
  if (page.context().browser()?.browserType().name() !== 'firefox') return;
  for (const frame of page.frames()) {
    await frame.evaluate((props) => {
      for (const prop of props) {
        Object.defineProperty(Element.prototype, prop, { configurable: true, get: () => null });
      }
    }, REFLECTED);
  }
}

export default class AxeBuilder extends Base {
  readonly #page: Page;

  constructor(params: Params) {
    super(params);
    this.#page = params.page;
  }

  override async analyze() {
    await hideElementReflection(this.#page);
    return super.analyze();
  }
}
