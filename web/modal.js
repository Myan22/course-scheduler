"use strict";

// Generic modal helpers shared by the course browser (web/app.js) and the
// schedule builder (web/schedule.js). Both pages include the same modal markup
// block (#modal-backdrop / #modal-title / #modal-body / #modal-actions /
// #modal-close); call initModal() once after that markup is in the DOM to wire
// the close button, backdrop click, and Escape handling.

import { escapeHtml } from "./selection.js";

const els = {
  backdrop: null,
  title: null,
  body: null,
  actions: null,
  close: null,
};

let modalKeydownHandler = null;

// Resolves the shared modal elements. Called lazily so the helpers work even if
// imported before the DOM is ready, but initModal() should be called once the
// markup exists.
function resolveEls() {
  if (els.backdrop) return;
  els.backdrop = document.getElementById("modal-backdrop");
  els.title = document.getElementById("modal-title");
  els.body = document.getElementById("modal-body");
  els.actions = document.getElementById("modal-actions");
  els.close = document.getElementById("modal-close");
}

export function closeModal() {
  resolveEls();
  if (!els.backdrop) return;
  els.backdrop.hidden = true;
  els.body.innerHTML = "";
  els.actions.innerHTML = "";
  if (modalKeydownHandler) {
    document.removeEventListener("keydown", modalKeydownHandler);
    modalKeydownHandler = null;
  }
}

// Opens the shared modal. `actions` is an array of { label, primary, onClick }.
// `onOpen` runs after the body is in the DOM (e.g. to focus an input).
export function openModal({ title, bodyHtml, actions = [], onOpen }) {
  resolveEls();
  els.title.textContent = title;
  els.body.innerHTML = bodyHtml;
  els.actions.innerHTML = "";

  for (const action of actions) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = action.label;
    if (action.primary) btn.className = "primary";
    btn.addEventListener("click", () => action.onClick({ close: closeModal }));
    els.actions.appendChild(btn);
  }

  els.backdrop.hidden = false;

  modalKeydownHandler = (e) => {
    if (e.key === "Escape") closeModal();
  };
  document.addEventListener("keydown", modalKeydownHandler);

  if (typeof onOpen === "function") onOpen();
}

// Small reusable "name this..." prompt built on the shared modal.
export function promptForName({ title, label, initial = "", confirmLabel = "Save", onConfirm }) {
  openModal({
    title,
    bodyHtml: `
      <label class="modal-field">
        <span>${escapeHtml(label)}</span>
        <input type="text" id="modal-name-input" value="${escapeHtml(initial)}" />
      </label>
      <p class="modal-error" id="modal-name-error" hidden></p>`,
    actions: [
      { label: "Cancel", onClick: ({ close }) => close() },
      {
        label: confirmLabel,
        primary: true,
        onClick: ({ close }) => {
          const input = document.getElementById("modal-name-input");
          const errorEl = document.getElementById("modal-name-error");
          const name = input.value.trim();
          if (!name) {
            errorEl.textContent = "Please enter a name.";
            errorEl.hidden = false;
            input.focus();
            return;
          }
          onConfirm(name, close);
        },
      },
    ],
    onOpen: () => {
      const input = document.getElementById("modal-name-input");
      input.focus();
      input.select();
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          els.actions.querySelector("button.primary").click();
        }
      });
    },
  });
}

// Wires the close button, backdrop click, and Escape handling. Call once after
// the modal markup is in the DOM.
export function initModal() {
  resolveEls();
  if (!els.backdrop) return;
  els.close.addEventListener("click", closeModal);
  els.backdrop.addEventListener("click", (e) => {
    if (e.target === els.backdrop) closeModal();
  });
}
