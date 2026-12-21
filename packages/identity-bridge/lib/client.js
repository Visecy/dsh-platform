window.__ModuleLoader__.load({ id: "@visecy/dsh-identity-bridge", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// packages/identity-bridge/src/client/index.tsx
var index_exports = {};
__export(index_exports, {
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(index_exports);

// packages/identity-bridge/src/client/AccountFooter.tsx
var import_react = require("react");
var import_dsh_client_ui_primitives = require("@deepseek-ai/dsh-client-ui-primitives");

// packages/identity-bridge/src/client/model.ts
var OIDC_USER_GLOBAL = "__DSH_OIDC_USER__";
function readOidcUser(source = globalThis) {
  const raw = source[OIDC_USER_GLOBAL];
  if (typeof raw !== "object" || raw === null) return void 0;
  const rec = raw;
  if (typeof rec.id !== "string" || rec.id.trim() === "") return void 0;
  const groups = Array.isArray(rec.groups) ? rec.groups.filter((g) => typeof g === "string" && g.trim() !== "") : [];
  const user = {
    id: rec.id.trim(),
    groups,
    signOutUrl: typeof rec.signOutUrl === "string" && rec.signOutUrl.trim() !== "" ? rec.signOutUrl.trim() : "/oauth2/sign_out"
  };
  if (typeof rec.email === "string" && rec.email.trim() !== "") user.email = rec.email.trim();
  if (typeof rec.preferredUsername === "string" && rec.preferredUsername.trim() !== "") {
    user.preferredUsername = rec.preferredUsername.trim();
  }
  return user;
}
function displayNameOf(user) {
  return user.preferredUsername ?? user.email ?? user.id;
}
function secondaryLineOf(user) {
  const primary = displayNameOf(user);
  if (user.email !== void 0 && user.email !== primary) return user.email;
  if (user.id !== primary) return user.id;
  return void 0;
}
function initialsOf(user) {
  const name = displayNameOf(user).trim();
  if (name === "") return "?";
  const first = Array.from(name)[0] ?? "?";
  return first.toUpperCase();
}

// packages/identity-bridge/src/client/AccountFooter.tsx
var import_jsx_runtime = require("react/jsx-runtime");
var STYLE_ID = "dsh-oidc-account-styles";
function injectAccountStyles() {
  if (typeof document === "undefined" || document.getElementById(STYLE_ID) !== null) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
.dsh-oidc-account-root {
  width: 100%;
  min-width: 0;
  display: flex;
}
.dsh-oidc-account-root[data-collapsed="true"] {
  width: auto;
  justify-content: center;
}
.dsh-oidc-account-anchor {
  width: 100%;
  min-width: 0;
  display: flex;
}
.dsh-oidc-account-root[data-collapsed="true"] .dsh-oidc-account-anchor {
  width: auto;
}
.dsh-oidc-account-trigger {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
  height: 36px;
  padding: 5px calc(var(--dsh-sidebar-row-padding, 12px) - var(--dsh-sidebar-paint-inset, 4px));
  box-sizing: border-box;
  border: none;
  border-inline: var(--dsh-sidebar-paint-inset, 4px) solid transparent;
  border-radius: var(--dsw-radius-md, 8px);
  background: transparent;
  background-clip: padding-box;
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  text-align: left;
  cursor: pointer;
}
.dsh-oidc-account-trigger[data-collapsed="true"] {
  width: 36px;
  height: 36px;
  padding: 0;
  border-inline: 0;
  justify-content: center;
  background-clip: border-box;
}
@media (hover: hover) {
  .dsh-oidc-account-trigger:hover {
    background-color: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
  }
}
.dsh-oidc-account-trigger[aria-expanded="true"] {
  background-color: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
}
.dsh-oidc-account-trigger:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe));
  outline-offset: -2px;
}
.dsh-oidc-account-avatar {
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  background-color: var(--dsw-alias-brand-primary, #4d6bfe);
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
  user-select: none;
}
.dsh-oidc-account-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-oidc-account-menu[role="menu"] {
  min-width: 200px;
  max-width: 280px;
}
`;
  document.head.appendChild(style);
}
function buildMenuItems(user) {
  const items = [
    { type: "label", id: "oidc-primary", text: displayNameOf(user) }
  ];
  const secondary = secondaryLineOf(user);
  if (secondary !== void 0) {
    items.push({ type: "label", id: "oidc-secondary", text: secondary });
  }
  if (user.groups.length > 0) {
    items.push({ type: "label", id: "oidc-groups", text: `\u7528\u6237\u7EC4\uFF1A${user.groups.join(", ")}` });
  }
  items.push(
    { type: "separator", id: "oidc-sep" },
    { id: "signout", label: "\u9000\u51FA\u767B\u5F55", danger: true }
  );
  return items;
}
function AccountFooter({ wide }) {
  const user = (0, import_react.useMemo)(() => readOidcUser(), []);
  const [open, setOpen] = (0, import_react.useState)(false);
  const handleClose = (0, import_react.useCallback)(() => {
    setOpen(false);
  }, []);
  const handleSelect = (0, import_react.useCallback)((id) => {
    setOpen(false);
    if (id === "signout" && user !== void 0) {
      window.location.assign(user.signOutUrl);
    }
  }, [user]);
  if (user === void 0) return null;
  const label = displayNameOf(user);
  const initials = initialsOf(user);
  const items = buildMenuItems(user);
  const button = /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
    "button",
    {
      type: "button",
      className: "dsh-oidc-account-trigger",
      "data-collapsed": !wide,
      "aria-label": label,
      "aria-haspopup": "menu",
      "aria-expanded": open,
      onClick: () => setOpen((prev) => !prev),
      children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dsh-oidc-account-avatar", "aria-hidden": "true", children: initials }),
        wide && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { className: "dsh-oidc-account-label", children: label })
      ]
    }
  );
  const anchor = wide ? button : /* @__PURE__ */ (0, import_jsx_runtime.jsx)(import_dsh_client_ui_primitives.Tooltip, { label, side: "right", portal: true, disabled: open, children: button });
  return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { className: "dsh-oidc-account-root", "data-collapsed": !wide, children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
    import_dsh_client_ui_primitives.Menu,
    {
      open,
      anchor,
      items,
      side: "top",
      align: "start",
      portal: true,
      className: "dsh-oidc-account-anchor",
      listClassName: "dsh-oidc-account-menu",
      onSelect: handleSelect,
      onClose: handleClose
    }
  ) });
}

// packages/identity-bridge/src/client/index.tsx
var inject = ["slots"];
function apply(ctx) {
  injectAccountStyles();
  ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
    name: "sidebar.footer.action",
    id: "oidc-account",
    order: 10
  }, AccountFooter));
}
return module.exports; } });
