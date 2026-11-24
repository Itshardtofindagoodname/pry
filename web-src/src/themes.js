// Themes and surface styles. Pure data and string building: no DOM, so the free server can use the same file to
// colour the pages and share images it draws for a person. The keys are stored in a person's profile; internal/hub/profile.go
// keeps the same list of keys and must change with this one.
//
// A theme is one palette with a fixed mode (light or dark). The Catppuccin, Nord, Dracula, Tokyo Night, Gruvbox and
// Rosé Pine palettes come from Tornedo's theme list; Monokai, Solarized and Pry's own two are added here.

//   c: bg, surface, surface-2, border, text, muted, accent, highlight, ok, warn, danger
//   s: keyword, string, number, function, type, property, tag
const T = (key, name, mode, c, s) => {
  const [bg, surface, surface2, border, text, muted, accent, ember, ok, warn, danger] = c;
  const [kw, str, num, fn, ty, prop, tag] = s;
  return Object.freeze({ key, name, mode, bg, surface, surface2, border, text, muted, accent, ember, ok, warn, danger, kw, str, num, fn, ty, prop, tag });
};

export const THEMES = Object.freeze([
  // light
  T('chalk', 'Chalk', 'light', ['#F5F6F4', '#FFFFFF', '#EDF0ED', '#DDE2DE', '#15201C', '#56645D', '#14513F', '#D9902B', '#17704A', '#8A5300', '#B3261E'], ['#8C1D56', '#0F7A52', '#B45309', '#1F5FBF', '#0B7285', '#6D3F8C', '#B4400F']),
  T('latte', 'Catppuccin Latte', 'light', ['#E6E9EF', '#EFF1F5', '#DCE0E8', '#CCD0DA', '#4C4F69', '#6C6F85', '#8839EF', '#DF8E1D', '#2F7D1E', '#A8610A', '#D20F39'], ['#8839EF', '#2F7D1E', '#D14E00', '#1E66F5', '#A8610A', '#BF3F9E', '#D20F39']),
  T('solarized-light', 'Solarized Light', 'light', ['#EEE8D5', '#FDF6E3', '#E6DFC8', '#D6CFB7', '#4A5F66', '#657B83', '#1F78B4', '#B58900', '#6B7A00', '#9A7300', '#C2261F'], ['#6B7A00', '#1D8A82', '#C02A6E', '#1F78B4', '#9A7300', '#5A5FB5', '#BD4310']),
  T('gruvbox-light', 'Gruvbox Light', 'light', ['#F2E5BC', '#FBF1C7', '#EBDBB2', '#D5C4A1', '#3C3836', '#665C54', '#9D6000', '#D65D0E', '#79740E', '#9A5F0A', '#9D0006'], ['#9D0006', '#79740E', '#8F3F71', '#076678', '#9A5F0A', '#427B58', '#AF3A03']),
  T('rosepine-dawn', 'Rosé Pine Dawn', 'light', ['#FAF4ED', '#FFFAF3', '#F2E9E1', '#DFDAD9', '#575279', '#797593', '#7A6494', '#EA9D34', '#286983', '#B87310', '#B4637A'], ['#7A6494', '#286983', '#B4635E', '#3E7D88', '#B87310', '#B4635E', '#B4637A']),
  // dark
  T('night', 'Pry Night', 'dark', ['#0E1512', '#141C18', '#1B2520', '#27342E', '#E7EEEA', '#97A69E', '#6FD3A5', '#F2B24A', '#5CD6A0', '#F2B24A', '#FF8078'], ['#F29BC4', '#7EE2B0', '#FFB86B', '#8DBBFF', '#5FD4E8', '#C9A4F0', '#FF9A6B']),
  T('tornedo', 'Tornedo', 'dark', ['#0E0E11', '#16161A', '#1C1C22', '#26262E', '#E8E8EA', '#A3A3AB', '#F2C14E', '#E8893B', '#7FBF7F', '#D9A441', '#D96A5F'], ['#E8893B', '#7FBF7F', '#F2C14E', '#5FB0C0', '#5CBEA8', '#A98CC4', '#D96A5F']),
  T('mocha', 'Catppuccin Mocha', 'dark', ['#181825', '#1E1E2E', '#2A2B3D', '#3B3D52', '#CDD6F4', '#A6ADC8', '#CBA6F7', '#F9E2AF', '#A6E3A1', '#FAB387', '#F38BA8'], ['#CBA6F7', '#A6E3A1', '#FAB387', '#89B4FA', '#F9E2AF', '#F5C2E7', '#F38BA8']),
  T('macchiato', 'Catppuccin Macchiato', 'dark', ['#1E2030', '#24273A', '#2F3349', '#3F4460', '#CAD3F5', '#A5ADCB', '#C6A0F6', '#EED49F', '#A6DA95', '#F5A97F', '#ED8796'], ['#C6A0F6', '#A6DA95', '#F5A97F', '#8AADF4', '#EED49F', '#F5BDE6', '#ED8796']),
  T('frappe', 'Catppuccin Frappé', 'dark', ['#292C3C', '#303446', '#3B3F55', '#4C5168', '#C6D0F5', '#A5ADCE', '#CA9EE6', '#E5C890', '#A6D189', '#EF9F76', '#E78284'], ['#CA9EE6', '#A6D189', '#EF9F76', '#8CAAEE', '#E5C890', '#F4B8E4', '#E78284']),
  T('nord', 'Nord', 'dark', ['#2E3440', '#3B4252', '#434C5E', '#4C566A', '#ECEFF4', '#A9B4C6', '#88C0D0', '#EBCB8B', '#A3BE8C', '#EBCB8B', '#D4767F'], ['#81A1C1', '#A3BE8C', '#B48EAD', '#88C0D0', '#8FBCBB', '#D8DEE9', '#D08770']),
  T('dracula', 'Dracula', 'dark', ['#21222C', '#282A36', '#343746', '#44475A', '#F8F8F2', '#A4ABC9', '#BD93F9', '#FF79C6', '#50FA7B', '#FFB86C', '#FF5555'], ['#FF79C6', '#F1FA8C', '#BD93F9', '#50FA7B', '#8BE9FD', '#FFB86C', '#FF79C6']),
  T('monokai', 'Monokai', 'dark', ['#1E1F1C', '#272822', '#34352C', '#49483E', '#F8F8F2', '#A8A48A', '#A6E22E', '#FD971F', '#A6E22E', '#FD971F', '#F92672'], ['#F92672', '#E6DB74', '#AE81FF', '#A6E22E', '#66D9EF', '#FD971F', '#F92672']),
  T('tokyonight', 'Tokyo Night', 'dark', ['#16161E', '#1A1B26', '#24283B', '#3B4261', '#C0CAF5', '#9AA5CE', '#7AA2F7', '#E0AF68', '#9ECE6A', '#E0AF68', '#F7768E'], ['#BB9AF7', '#9ECE6A', '#FF9E64', '#7AA2F7', '#2AC3DE', '#73DACA', '#F7768E']),
  T('gruvbox', 'Gruvbox', 'dark', ['#1D2021', '#282828', '#3C3836', '#504945', '#EBDBB2', '#A89984', '#FABD2F', '#FE8019', '#B8BB26', '#FE8019', '#FB4934'], ['#FB4934', '#B8BB26', '#D3869B', '#83A598', '#FABD2F', '#8EC07C', '#FE8019']),
  T('rosepine', 'Rosé Pine', 'dark', ['#191724', '#1F1D2E', '#26233A', '#403D52', '#E0DEF4', '#908CAA', '#C4A7E7', '#F6C177', '#9CCFD8', '#F6C177', '#EB6F92'], ['#C4A7E7', '#F6C177', '#EBBCBA', '#9CCFD8', '#EB6F92', '#EBBCBA', '#EB6F92']),
  T('solarized-dark', 'Solarized Dark', 'dark', ['#002B36', '#073642', '#0D4452', '#1C5260', '#A3B1B1', '#8196A0', '#2AA1E8', '#B58900', '#859900', '#B58900', '#DC322F'], ['#859900', '#2AA198', '#D33682', '#268BD2', '#B58900', '#6C71C4', '#CB4B16']),
  // Private: the drafting-table look of devtag.fun. The grid and grain are drawn by style.css from data-theme="blueprint".
  T('blueprint', 'Blueprint', 'dark', ['#1B3894', '#22429F', '#2A4EB0', '#5C76BB', '#EEF5FF', '#B7C8EA', '#FF9F1C', '#FFB84D', '#8DE3B5', '#FFB84D', '#FF8A80'], ['#FFB84D', '#9FE3C0', '#FF9F1C', '#8DC2FF', '#7FE0E8', '#C9B6FF', '#FF8A80']),
]);

// A theme only its owner can pick. The server refuses it for everyone else (core/api/people.js) and the studio hides it.
// The colours still ship in the app like every other theme: this keeps other people from choosing it, not from reading it.
export const PRIVATE_THEMES = Object.freeze({ blueprint: 'debarjunthakur' });
export const themeAllowed = (key, name) => !PRIVATE_THEMES[key] || String(name).toLowerCase() === PRIVATE_THEMES[key];

// How the panels, buttons and fields are made. The look is drawn by style.css from data-surface.
export const SURFACES = Object.freeze([
  { key: 'flat', name: 'Flat', text: 'Hairline borders on solid panels.' },
  { key: 'glass', name: 'Glass', text: 'Frosted panes over soft colour.' },
  { key: 'soft', name: 'Soft', text: 'Neumorphic: pressed out of one material.' },
  { key: 'hard', name: 'Hard', text: 'Thick lines and offset shadows.' },
]);

export const DEFAULT_THEME = 'chalk';
export const DEFAULT_SURFACE = 'flat';
export const THEME_KEYS = THEMES.map((t) => t.key);
export const SURFACE_KEYS = SURFACES.map((s) => s.key);

export const themeOf = (key) => THEMES.find((t) => t.key === key) || THEMES[0];
export const surfaceOf = (key) => SURFACES.find((s) => s.key === key) || SURFACES[0];

// Readable text on top of a colour: dark on light colours, white on dark ones.
export function onColor(hex) {
  const n = parseInt(hex.slice(1), 16);
  const lum = 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
  return lum > 150 ? '#10131f' : '#ffffff';
}

/** The CSS custom properties of a theme, as declarations to put inside :root { }. */
export function themeDecls(key) {
  const t = themeOf(key);
  const v = { bg: t.bg, surface: t.surface, 'surface-2': t.surface2, border: t.border, text: t.text, muted: t.muted, accent: t.accent, 'on-accent': onColor(t.accent),
    ember: t.ember, ok: t.ok, warn: t.warn, danger: t.danger, 'c-keyword': t.kw, 'c-string': t.str, 'c-number': t.num, 'c-func': t.fn, 'c-type': t.ty, 'c-prop': t.prop, 'c-tag': t.tag };
  return Object.entries(v).map(([k, x]) => `--${k}:${x}`).join(';') + `;color-scheme:${t.mode}`;
}
