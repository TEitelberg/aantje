/// <reference lib="dom" />
import { escapeHtml } from '../html-escape';

// The logo of aantje reaches a page as an element that the extension writes into the markup, not as an address that the
// script reads out of the page and assigns to an image: the script only copies the element. It sits in a template, so
// it loads nothing until a header takes a copy.
const LOGO_ID = 'aantje-logo';

/**
 * The markup of the logo for the page (`webviewHtml`); `address` is the webview address of `media/logo.png`. The logo is
 * decoration: the title next to it says what the page is.
 */
export function logoMarkup(address: string): string {
  return `<template id="${LOGO_ID}"><img class="aantje-logo" alt="" aria-hidden="true" src="${escapeHtml(address)}"></template>`;
}

/** A copy of the logo element of the page for a header; none on a page that has no logo. */
export function pageLogo(): Element | undefined {
  const template = document.getElementById(LOGO_ID);
  const logo = template instanceof HTMLTemplateElement ? template.content.firstElementChild : null;
  return logo ? document.importNode(logo, true) : undefined;
}
