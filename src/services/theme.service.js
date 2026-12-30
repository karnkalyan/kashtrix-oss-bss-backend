const tokenKeys = ['background','foreground','card','cardForeground','muted','mutedForeground','primary','primaryForeground','secondary','secondaryForeground','accent','accentForeground','border','input','ring','destructive','destructiveForeground','radius','fontSans','fontHeading','sidebar','sidebarForeground','sidebarIconStyle','uiStyle'];
const colorKeys = new Set(tokenKeys.filter(key => !['radius','fontSans','fontHeading','sidebarIconStyle','uiStyle'].includes(key)));
const validUiStyles = ['soft','materialize','liquid-glass','neumorphism','metronic','adminlte','neobrutal','cyber','editorial','rounded-pill','enterprise','compact-noc','nordic','simul-oss-bss','skote','oneui','isomorphic','velzon','vuexy','metronic-tailwind'];
const safeColor = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const safeSize = /^(?:0|[0-9]+(?:\.[0-9]+)?)(?:px|rem|em|%)$/;
const safeFont = /^[a-z0-9 ,.'"-]{1,120}$/i;

// 1. Default UI (Kashtrix Classic Slate) - Kept as Default
const defaultLight = {
  background: '#f8fafc',
  foreground: '#0f172a',
  card: '#ffffff',
  cardForeground: '#0f172a',
  muted: '#f1f5f9',
  mutedForeground: '#64748b',
  primary: '#4f46e5',
  primaryForeground: '#ffffff',
  secondary: '#f1f5f9',
  secondaryForeground: '#334155',
  accent: '#e0e7ff',
  accentForeground: '#3730a3',
  border: '#e2e8f0',
  input: '#e2e8f0',
  ring: '#6366f1',
  destructive: '#ef4444',
  destructiveForeground: '#ffffff',
  radius: '0.625rem',
  fontSans: 'Inter, sans-serif',
  fontHeading: 'Sora, sans-serif',
  sidebar: '#ffffff',
  sidebarForeground: '#0f172a',
  sidebarIconStyle: 'colored',
  uiStyle: 'enterprise'
};

const defaultDark = {
  ...defaultLight,
  background: '#0d1117',
  foreground: '#f0f6fc',
  card: '#161b22',
  cardForeground: '#f0f6fc',
  muted: '#21262d',
  mutedForeground: '#8b949e',
  primary: '#818cf8',
  primaryForeground: '#0d1117',
  secondary: '#21262d',
  secondaryForeground: '#f0f6fc',
  accent: '#1e1e38',
  accentForeground: '#a5b4fc',
  border: '#30363d',
  input: '#30363d',
  ring: '#6366f1',
  sidebar: '#0d1117',
  sidebarForeground: '#f0f6fc'
};

// 2. Kashtrix Intelligent Purple (AI Signature)
const purpleLight = {
  background: '#faf8fc',
  foreground: '#1b1024',
  card: '#ffffff',
  cardForeground: '#1b1024',
  muted: '#f4eeff',
  mutedForeground: '#6f6078',
  primary: '#7c3aed',
  primaryForeground: '#ffffff',
  secondary: '#f3e8ff',
  secondaryForeground: '#4a1b7a',
  accent: '#e11d72',
  accentForeground: '#ffffff',
  border: '#e8dff0',
  input: '#e8dff0',
  ring: '#8b5cf6',
  destructive: '#ef4444',
  destructiveForeground: '#ffffff',
  radius: '0.75rem',
  fontSans: 'Inter, sans-serif',
  fontHeading: 'Sora, sans-serif',
  sidebar: '#ffffff',
  sidebarForeground: '#1b1024',
  sidebarIconStyle: 'colored',
  uiStyle: 'soft'
};

const purpleDark = {
  ...purpleLight,
  background: '#09050f',
  foreground: '#ffffff',
  card: '#1a0d24',
  cardForeground: '#ffffff',
  muted: '#2b0d3a',
  mutedForeground: '#b8a8c2',
  primary: '#a78bfa',
  primaryForeground: '#14091c',
  secondary: '#2a1736',
  secondaryForeground: '#f6effa',
  accent: '#ff4d8d',
  accentForeground: '#1b0710',
  border: '#342044',
  input: '#342044',
  ring: '#e11d72',
  sidebar: '#0d0613',
  sidebarForeground: '#ffffff'
};

// 3. Cyber Blue NOC (Telecom Operations)
const blueLight = {
  background: '#f0f9ff',
  foreground: '#082f49',
  card: '#ffffff',
  cardForeground: '#082f49',
  muted: '#e0f2fe',
  mutedForeground: '#0369a1',
  primary: '#0284c7',
  primaryForeground: '#ffffff',
  secondary: '#e0f2fe',
  secondaryForeground: '#075985',
  accent: '#06b6d4',
  accentForeground: '#082f49',
  border: '#bae6fd',
  input: '#bae6fd',
  ring: '#0284c7',
  destructive: '#ef4444',
  destructiveForeground: '#ffffff',
  radius: '0.5rem',
  fontSans: 'Inter, sans-serif',
  fontHeading: 'Space Grotesk, sans-serif',
  sidebar: '#ffffff',
  sidebarForeground: '#082f49',
  sidebarIconStyle: 'colored'
};

const blueDark = {
  ...blueLight,
  background: '#07101d',
  foreground: '#e0f2fe',
  card: '#0f1b2c',
  cardForeground: '#e0f2fe',
  muted: '#162a42',
  mutedForeground: '#7dd3fc',
  primary: '#38bdf8',
  primaryForeground: '#07101d',
  secondary: '#162a42',
  secondaryForeground: '#e0f2fe',
  accent: '#22d3ee',
  accentForeground: '#07101d',
  border: '#1e3a5f',
  input: '#1e3a5f',
  ring: '#38bdf8',
  sidebar: '#050c17',
  sidebarForeground: '#e0f2fe'
};

// 4. Emerald Fiber (High-Reliability Green)
const emeraldLight = {
  background: '#f0fdf4',
  foreground: '#052e16',
  card: '#ffffff',
  cardForeground: '#052e16',
  muted: '#dcfce7',
  mutedForeground: '#15803d',
  primary: '#059669',
  primaryForeground: '#ffffff',
  secondary: '#d1fae5',
  secondaryForeground: '#065f46',
  accent: '#10b981',
  accentForeground: '#ffffff',
  border: '#bbf7d0',
  input: '#bbf7d0',
  ring: '#059669',
  destructive: '#ef4444',
  destructiveForeground: '#ffffff',
  radius: '0.625rem',
  fontSans: 'Inter, sans-serif',
  fontHeading: 'Sora, sans-serif',
  sidebar: '#ffffff',
  sidebarForeground: '#052e16',
  sidebarIconStyle: 'colored'
};

const emeraldDark = {
  ...emeraldLight,
  background: '#04140d',
  foreground: '#ecfdf5',
  card: '#0a2217',
  cardForeground: '#ecfdf5',
  muted: '#133827',
  mutedForeground: '#6ee7b7',
  primary: '#34d399',
  primaryForeground: '#04140d',
  secondary: '#133827',
  secondaryForeground: '#ecfdf5',
  accent: '#10b981',
  accentForeground: '#04140d',
  border: '#1b4d37',
  input: '#1b4d37',
  ring: '#34d399',
  sidebar: '#020d08',
  sidebarForeground: '#ecfdf5'
};

// 5. Amber Gold Enterprise (Executive Billing)
const amberLight = {
  background: '#fffbeb',
  foreground: '#451a03',
  card: '#ffffff',
  cardForeground: '#451a03',
  muted: '#fef3c7',
  mutedForeground: '#b45309',
  primary: '#d97706',
  primaryForeground: '#ffffff',
  secondary: '#fef3c7',
  secondaryForeground: '#92400e',
  accent: '#f59e0b',
  accentForeground: '#451a03',
  border: '#fde68a',
  input: '#fde68a',
  ring: '#d97706',
  destructive: '#ef4444',
  destructiveForeground: '#ffffff',
  radius: '0.625rem',
  fontSans: 'Inter, sans-serif',
  fontHeading: 'Sora, sans-serif',
  sidebar: '#ffffff',
  sidebarForeground: '#451a03',
  sidebarIconStyle: 'colored'
};

const amberDark = {
  ...amberLight,
  background: '#140d04',
  foreground: '#fef3c7',
  card: '#21180b',
  cardForeground: '#fef3c7',
  muted: '#36240d',
  mutedForeground: '#fcd34d',
  primary: '#fbbf24',
  primaryForeground: '#140d04',
  secondary: '#36240d',
  secondaryForeground: '#fef3c7',
  accent: '#f59e0b',
  accentForeground: '#140d04',
  border: '#452b0d',
  input: '#452b0d',
  ring: '#fbbf24',
  sidebar: '#0f0a03',
  sidebarForeground: '#fef3c7'
};

// 6. Obsidian Crimson (Critical SOC / Security)
const crimsonLight = {
  background: '#fff1f2',
  foreground: '#4c0519',
  card: '#ffffff',
  cardForeground: '#4c0519',
  muted: '#ffe4e6',
  mutedForeground: '#be123c',
  primary: '#e11d48',
  primaryForeground: '#ffffff',
  secondary: '#ffe4e6',
  secondaryForeground: '#9f1239',
  accent: '#f43f5e',
  accentForeground: '#ffffff',
  border: '#fecdd3',
  input: '#fecdd3',
  ring: '#e11d48',
  destructive: '#b91c1c',
  destructiveForeground: '#ffffff',
  radius: '0.625rem',
  fontSans: 'Inter, sans-serif',
  fontHeading: 'Sora, sans-serif',
  sidebar: '#ffffff',
  sidebarForeground: '#4c0519',
  sidebarIconStyle: 'colored'
};

const crimsonDark = {
  ...crimsonLight,
  background: '#110609',
  foreground: '#ffe4e6',
  card: '#1f0b11',
  cardForeground: '#ffe4e6',
  muted: '#36111b',
  mutedForeground: '#fda4af',
  primary: '#fb7185',
  primaryForeground: '#110609',
  secondary: '#36111b',
  secondaryForeground: '#ffe4e6',
  accent: '#f43f5e',
  accentForeground: '#110609',
  border: '#4c111f',
  input: '#4c111f',
  ring: '#fb7185',
  sidebar: '#0c0406',
  sidebarForeground: '#ffe4e6'
};

// 7. Frosted Glass Studio
const glassLight = {
  background: '#eef2ff',
  foreground: '#1e1b4b',
  card: '#ffffff',
  cardForeground: '#1e1b4b',
  muted: '#e0e7ff',
  mutedForeground: '#4338ca',
  primary: '#4338ca',
  primaryForeground: '#ffffff',
  secondary: '#e0e7ff',
  secondaryForeground: '#312e81',
  accent: '#06b6d4',
  accentForeground: '#ffffff',
  border: '#c7d2fe',
  input: '#c7d2fe',
  ring: '#4f46e5',
  destructive: '#ef4444',
  destructiveForeground: '#ffffff',
  radius: '1.125rem',
  fontSans: 'DM Sans, Inter, sans-serif',
  fontHeading: 'Sora, sans-serif',
  sidebar: '#f5f7ff',
  sidebarForeground: '#1e1b4b',
  sidebarIconStyle: 'colored',
  uiStyle: 'glass'
};
const glassDark = {
  ...glassLight,
  background: '#090d1f',
  foreground: '#e0e7ff',
  card: '#111836',
  cardForeground: '#e0e7ff',
  muted: '#1e2752',
  mutedForeground: '#a5b4fc',
  primary: '#818cf8',
  primaryForeground: '#090d1f',
  secondary: '#1e2752',
  secondaryForeground: '#e0e7ff',
  accent: '#22d3ee',
  accentForeground: '#090d1f',
  border: '#2e3a6e',
  input: '#2e3a6e',
  ring: '#818cf8',
  sidebar: '#060916',
  sidebarForeground: '#e0e7ff'
};

// 8. Neo-Brutalist Bold
const brutalLight = {
  background: '#fefce8',
  foreground: '#09090b',
  card: '#ffffff',
  cardForeground: '#09090b',
  muted: '#fef08a',
  mutedForeground: '#27272a',
  primary: '#2563eb',
  primaryForeground: '#ffffff',
  secondary: '#fde047',
  secondaryForeground: '#09090b',
  accent: '#f97316',
  accentForeground: '#ffffff',
  border: '#09090b',
  input: '#09090b',
  ring: '#2563eb',
  destructive: '#dc2626',
  destructiveForeground: '#ffffff',
  radius: '0px',
  fontSans: 'Space Grotesk, Inter, sans-serif',
  fontHeading: 'Space Grotesk, sans-serif',
  sidebar: '#fef9c3',
  sidebarForeground: '#09090b',
  sidebarIconStyle: 'theme',
  uiStyle: 'neobrutal'
};
const brutalDark = {
  ...brutalLight,
  background: '#09090b',
  foreground: '#fafafa',
  card: '#18181b',
  cardForeground: '#fafafa',
  muted: '#27272a',
  mutedForeground: '#fde047',
  primary: '#facc15',
  primaryForeground: '#09090b',
  secondary: '#27272a',
  secondaryForeground: '#fafafa',
  accent: '#38bdf8',
  accentForeground: '#09090b',
  border: '#facc15',
  input: '#facc15',
  ring: '#facc15',
  sidebar: '#09090b',
  sidebarForeground: '#fafafa'
};

// 9. Nordic Arctic Frost
const nordicLight = {
  background: '#f1f5f9',
  foreground: '#0f172a',
  card: '#ffffff',
  cardForeground: '#0f172a',
  muted: '#e2e8f0',
  mutedForeground: '#475569',
  primary: '#0284c7',
  primaryForeground: '#ffffff',
  secondary: '#e0f2fe',
  secondaryForeground: '#0369a1',
  accent: '#0d9488',
  accentForeground: '#ffffff',
  border: '#cbd5e1',
  input: '#cbd5e1',
  ring: '#0284c7',
  destructive: '#e11d48',
  destructiveForeground: '#ffffff',
  radius: '0.875rem',
  fontSans: 'Inter, sans-serif',
  fontHeading: 'Inter, sans-serif',
  sidebar: '#f8fafc',
  sidebarForeground: '#0f172a',
  sidebarIconStyle: 'monochrome',
  uiStyle: 'nordic'
};
const nordicDark = {
  ...nordicLight,
  background: '#0b1219',
  foreground: '#e2e8f0',
  card: '#131e29',
  cardForeground: '#e2e8f0',
  muted: '#1e2c3a',
  mutedForeground: '#94a3b8',
  primary: '#38bdf8',
  primaryForeground: '#0b1219',
  secondary: '#1e2c3a',
  secondaryForeground: '#e2e8f0',
  accent: '#2dd4bf',
  accentForeground: '#0b1219',
  border: '#253545',
  input: '#253545',
  ring: '#38bdf8',
  sidebar: '#070d12',
  sidebarForeground: '#e2e8f0'
};

// 10. Sunset Coral Pill Studio
const coralLight = {
  background: '#fff7ed',
  foreground: '#431407',
  card: '#ffffff',
  cardForeground: '#431407',
  muted: '#ffedd5',
  mutedForeground: '#9a3412',
  primary: '#ea580c',
  primaryForeground: '#ffffff',
  secondary: '#fed7aa',
  secondaryForeground: '#7c2d12',
  accent: '#e11d48',
  accentForeground: '#ffffff',
  border: '#fed7aa',
  input: '#fed7aa',
  ring: '#ea580c',
  destructive: '#dc2626',
  destructiveForeground: '#ffffff',
  radius: '1.25rem',
  fontSans: 'Plus Jakarta Sans, Inter, sans-serif',
  fontHeading: 'Sora, sans-serif',
  sidebar: '#ffffff',
  sidebarForeground: '#431407',
  sidebarIconStyle: 'colored',
  uiStyle: 'rounded-pill'
};
const coralDark = {
  ...coralLight,
  background: '#170904',
  foreground: '#ffedd5',
  card: '#261008',
  cardForeground: '#ffedd5',
  muted: '#3b190c',
  mutedForeground: '#fdba74',
  primary: '#fb923c',
  primaryForeground: '#170904',
  secondary: '#3b190c',
  secondaryForeground: '#ffedd5',
  accent: '#fb7185',
  accentForeground: '#170904',
  border: '#522210',
  input: '#522210',
  ring: '#fb923c',
  sidebar: '#100603',
  sidebarForeground: '#ffedd5'
};

const themed = (light, dark) => ({ light, dark });

const presets = [
  // Original 6 Kashtrix Color Schemas (all preserved)
  { name: 'Default UI (Kashtrix Slate)', description: 'Original clean enterprise Kashtrix Slate layout with light responsive sidebar.', tokens: themed(defaultLight, defaultDark) },
  { name: 'Kashtrix Intelligent Purple', description: 'Signature Kashtrix AI deep purple & pink theme with soft elevated cards.', tokens: themed({ ...purpleLight, primary: '#4A1B7A', accent: '#e11d72', uiStyle: 'soft' }, { ...purpleDark, primary: '#8055B3', accent: '#e11d72', uiStyle: 'soft' }) },
  { name: 'Cyber Blue NOC', description: 'Telecom operations workspace optimized for high-speed fiber and core network monitoring.', tokens: themed({ ...blueLight, uiStyle: 'compact-noc' }, { ...blueDark, uiStyle: 'compact-noc' }) },
  { name: 'Emerald Fiber', description: 'High-availability green color schema with crisp network status indicators.', tokens: themed({ ...emeraldLight, uiStyle: 'enterprise' }, { ...emeraldDark, uiStyle: 'enterprise' }) },
  { name: 'Amber Gold Enterprise', description: 'Executive revenue and subscriber billing color schema with rich amber tones.', tokens: themed({ ...amberLight, uiStyle: 'enterprise' }, { ...amberDark, uiStyle: 'enterprise' }) },
  { name: 'Obsidian Crimson', description: 'High-visibility security operations color schema for urgent alert management.', tokens: themed({ ...crimsonLight, uiStyle: 'enterprise' }, { ...crimsonDark, uiStyle: 'enterprise' }) },

  // Distinct Full-UI Design System Architectures
  { name: 'Materialize (Material Design)', description: 'Material elevated cards, uppercase raised buttons, bottom-lined inputs, and bold ink tabs.', tokens: themed({ ...defaultLight, background: '#f5f5f5', card: '#ffffff', sidebar: '#ffffff', primary: '#1976d2', accent: '#00bfa5', border: '#e0e0e0', input: '#bdbdbd', fontSans: 'Roboto, Inter, sans-serif', fontHeading: 'Roboto, sans-serif', radius: '0.25rem', uiStyle: 'materialize' }, { ...defaultDark, background: '#121212', card: '#1e1e1e', sidebar: '#181818', primary: '#64b5f6', accent: '#1de9b6', border: '#333333', input: '#555555', fontSans: 'Roboto, Inter, sans-serif', fontHeading: 'Roboto, sans-serif', radius: '0.25rem', uiStyle: 'materialize' }) },
  { name: 'Liquid Glass (macOS)', description: 'Ambient mesh backdrop with multi-layer frosted glass cards, floating glass sidebar, and glossy pills.', tokens: themed({ ...glassLight, fontSans: 'DM Sans, Inter, sans-serif', fontHeading: 'Plus Jakarta Sans, sans-serif', uiStyle: 'liquid-glass' }, { ...glassDark, fontSans: 'DM Sans, Inter, sans-serif', fontHeading: 'Plus Jakarta Sans, sans-serif', uiStyle: 'liquid-glass' }) },
  { name: 'Neumorphism (Soft UI)', description: 'Tactile extruded soft-plastic cards, raised buttons, and sunken inset inputs.', tokens: themed({ ...defaultLight, background: '#e4ebf5', card: '#e4ebf5', sidebar: '#e4ebf5', muted: '#dae2ee', border: '#d0dae8', primary: '#5b6af0', fontSans: 'Plus Jakarta Sans, Inter, sans-serif', fontHeading: 'Plus Jakarta Sans, sans-serif', radius: '1.15rem', uiStyle: 'neumorphism' }, { ...defaultDark, background: '#1e222b', card: '#1e222b', sidebar: '#1e222b', muted: '#262b36', border: '#2d3340', primary: '#7c8aff', fontSans: 'Plus Jakarta Sans, Inter, sans-serif', fontHeading: 'Plus Jakarta Sans, sans-serif', radius: '1.15rem', uiStyle: 'neumorphism' }) },
  { name: 'Metronic Enterprise', description: 'Dark #1e1e2d sidebar, solid soft-fill inputs, royal blue actions, and Poppins UI.', tokens: themed({ ...defaultLight, background: '#f5f8fa', card: '#ffffff', sidebar: '#1e1e2d', sidebarForeground: '#b5b5c3', primary: '#009ef7', accent: '#50cd89', border: '#eff2f5', input: '#f5f8fa', fontSans: 'Poppins, Inter, sans-serif', fontHeading: 'Poppins, sans-serif', radius: '0.475rem', uiStyle: 'metronic' }, { ...defaultDark, background: '#151521', card: '#1e1e2d', sidebar: '#151521', sidebarForeground: '#b5b5c3', primary: '#009ef7', accent: '#50cd89', border: '#2b2b40', input: '#1b1b29', fontSans: 'Poppins, Inter, sans-serif', fontHeading: 'Poppins, sans-serif', radius: '0.475rem', uiStyle: 'metronic' }) },
  { name: 'AdminLTE Classic', description: 'Dark charcoal #343a40 sidebar, 3px top-accented cards, boxed folder tabs, and dense admin tables.', tokens: themed({ ...defaultLight, background: '#f4f6f9', card: '#ffffff', sidebar: '#343a40', sidebarForeground: '#c2c7d0', primary: '#007bff', accent: '#28a745', border: '#dee2e6', input: '#ced4da', fontSans: 'Inter, sans-serif', fontHeading: 'Inter, sans-serif', radius: '0.25rem', uiStyle: 'adminlte' }, { ...defaultDark, background: '#1a1d20', card: '#212529', sidebar: '#16191c', sidebarForeground: '#c2c7d0', primary: '#3f97ff', accent: '#28a745', border: '#343a40', input: '#495057', fontSans: 'Inter, sans-serif', fontHeading: 'Inter, sans-serif', radius: '0.25rem', uiStyle: 'adminlte' }) },
  { name: 'Neo-Brutalist Bold', description: '0px razor corners, 2px black borders, hard 4px offset shadows, and bold Space Grotesk type.', tokens: themed(brutalLight, brutalDark) },
  { name: 'Cyberpunk NOC HUD', description: 'Dark matrix grid, glowing neon borders, monospace telemetry headers, and high-density tables.', tokens: themed({ ...blueLight, background: '#070b14', foreground: '#e0f2fe', card: '#0d1526', cardForeground: '#e0f2fe', sidebar: '#050811', sidebarForeground: '#bae6fd', muted: '#132038', mutedForeground: '#7dd3fc', border: '#1d3557', input: '#1d3557', primary: '#06b6d4', primaryForeground: '#04111a', accent: '#ec4899', radius: '0.15rem', fontSans: 'JetBrains Mono, monospace', fontHeading: 'Space Grotesk, monospace', uiStyle: 'cyber' }, { ...blueDark, background: '#050811', card: '#0b1222', sidebar: '#04060d', primary: '#22d3ee', accent: '#f43f5e', radius: '0.15rem', fontSans: 'JetBrains Mono, monospace', fontHeading: 'Space Grotesk, monospace', uiStyle: 'cyber' }) },
  { name: 'Editorial Luxury Serif', description: 'Playfair Display serif headings, warm ivory paper canvas, hairline borders, and underlined tabs.', tokens: themed({ ...amberLight, background: '#faf7f2', card: '#ffffff', sidebar: '#f5f0e8', primary: '#92400e', accent: '#b45309', border: '#e5ddd0', radius: '0.125rem', fontSans: 'DM Sans, Inter, sans-serif', fontHeading: 'Playfair Display, Georgia, serif', uiStyle: 'editorial' }, { ...amberDark, background: '#15120e', card: '#1e1a14', sidebar: '#120f0b', primary: '#f59e0b', border: '#332b20', radius: '0.125rem', fontSans: 'DM Sans, Inter, sans-serif', fontHeading: 'Playfair Display, Georgia, serif', uiStyle: 'editorial' }) },
  { name: 'Sunset Coral Pill', description: 'Plush 28px rounded cards, full-pill buttons/inputs/tabs, and warm Poppins styling.', tokens: themed({ ...coralLight, fontSans: 'Poppins, Inter, sans-serif', fontHeading: 'Poppins, sans-serif', uiStyle: 'rounded-pill' }, { ...coralDark, fontSans: 'Poppins, Inter, sans-serif', fontHeading: 'Poppins, sans-serif', uiStyle: 'rounded-pill' }) },

  // Classic Admin Reference Templates (Added alongside Kashtrix themes)
  { name: 'Simul OSS BSS (Classic)', description: 'Original emerald Simul OSS BSS glassmorphic sidebar, navbar, and clean rounded cards.', tokens: themed({ ...emeraldLight, background: '#f9fafb', foreground: '#111827', card: '#ffffff', cardForeground: '#111827', muted: '#f1f5f9', mutedForeground: '#64748b', primary: '#10b981', primaryForeground: '#ffffff', secondary: '#f1f5f9', secondaryForeground: '#0f172a', accent: '#d1fae5', accentForeground: '#065f46', border: '#e2e8f0', input: '#e2e8f0', ring: '#10b981', radius: '0.75rem', fontSans: 'Inter, sans-serif', fontHeading: 'Inter, sans-serif', sidebar: '#ffffff', sidebarForeground: '#111827', sidebarIconStyle: 'colored', uiStyle: 'simul-oss-bss' }, { ...emeraldDark, background: '#0b1120', foreground: '#f9fafb', card: '#1e293b', cardForeground: '#f9fafb', muted: '#334155', mutedForeground: '#94a3b8', primary: '#22c55e', primaryForeground: '#052e16', border: '#334155', input: '#334155', ring: '#16a34a', radius: '0.75rem', sidebar: '#111928', sidebarForeground: '#f9fafb', sidebarIconStyle: 'colored', uiStyle: 'simul-oss-bss' }) },
  { name: 'Skote Admin', description: 'Deep #2a3042 navy sidebar, #f8f8fb canvas, cobalt #556ee6 primary, and crisp boxed cards & inputs.', tokens: themed({ ...defaultLight, background: '#f8f8fb', foreground: '#495057', card: '#ffffff', cardForeground: '#495057', muted: '#eff2f7', mutedForeground: '#74788d', primary: '#556ee6', primaryForeground: '#ffffff', secondary: '#eff2f7', secondaryForeground: '#495057', accent: '#34c38f', accentForeground: '#ffffff', border: '#eff2f7', input: '#ced4da', ring: '#556ee6', radius: '0.375rem', fontSans: 'Poppins, Inter, sans-serif', fontHeading: 'Poppins, sans-serif', sidebar: '#2a3042', sidebarForeground: '#a6b0cf', sidebarIconStyle: 'monochrome', uiStyle: 'skote' }, { ...defaultDark, background: '#222736', foreground: '#e9ecef', card: '#2a3042', cardForeground: '#e9ecef', muted: '#32394e', mutedForeground: '#a6b0cf', primary: '#556ee6', primaryForeground: '#ffffff', secondary: '#32394e', secondaryForeground: '#e9ecef', accent: '#34c38f', accentForeground: '#ffffff', border: '#32394e', input: '#32394e', ring: '#556ee6', radius: '0.375rem', fontSans: 'Poppins, Inter, sans-serif', fontHeading: 'Poppins, sans-serif', sidebar: '#2a3042', sidebarForeground: '#a6b0cf', sidebarIconStyle: 'monochrome', uiStyle: 'skote' }) },
  { name: 'OneUI Workspace', description: 'Crisp slate #1f2937 sidebar, #ebeef2 structured canvas, royal #0665d0 blue, and sharp 4px utility blocks.', tokens: themed({ ...defaultLight, background: '#ebeef2', foreground: '#1f2937', card: '#ffffff', cardForeground: '#1f2937', muted: '#f6f7f9', mutedForeground: '#64748b', primary: '#0665d0', primaryForeground: '#ffffff', secondary: '#e5e9f0', secondaryForeground: '#1f2937', accent: '#3b82f6', accentForeground: '#ffffff', border: '#dfe3ea', input: '#cfd6e1', ring: '#0665d0', radius: '0.25rem', fontSans: 'Inter, sans-serif', fontHeading: 'Inter, sans-serif', sidebar: '#1f2937', sidebarForeground: '#cbd5e1', sidebarIconStyle: 'monochrome', uiStyle: 'oneui' }, { ...defaultDark, background: '#181e29', foreground: '#e2e8f0', card: '#202837', cardForeground: '#e2e8f0', muted: '#283244', mutedForeground: '#94a3b8', primary: '#3b82f6', primaryForeground: '#ffffff', secondary: '#283244', secondaryForeground: '#e2e8f0', accent: '#0665d0', accentForeground: '#ffffff', border: '#2f3a4f', input: '#2f3a4f', ring: '#3b82f6', radius: '0.25rem', fontSans: 'Inter, sans-serif', fontHeading: 'Inter, sans-serif', sidebar: '#141923', sidebarForeground: '#cbd5e1', sidebarIconStyle: 'monochrome', uiStyle: 'oneui' }) },
  { name: 'Isomorphic Minimal', description: 'Airy pure-white sidebar & canvas, hairline #e5e7eb borders, monochrome #111111 CTAs, and clean editorial typography.', tokens: themed({ ...defaultLight, background: '#ffffff', foreground: '#111111', card: '#ffffff', cardForeground: '#111111', muted: '#f5f5f5', mutedForeground: '#666666', primary: '#111111', primaryForeground: '#ffffff', secondary: '#f1f1f1', secondaryForeground: '#111111', accent: '#3872fa', accentForeground: '#ffffff', border: '#e3e3e3', input: '#d4d4d4', ring: '#111111', radius: '0.625rem', fontSans: 'Inter, sans-serif', fontHeading: 'Lexend Deca, Inter, sans-serif', sidebar: '#ffffff', sidebarForeground: '#333333', sidebarIconStyle: 'monochrome', uiStyle: 'isomorphic' }, { ...defaultDark, background: '#08090c', foreground: '#f5f5f5', card: '#111111', cardForeground: '#f5f5f5', muted: '#1f1f1f', mutedForeground: '#a3a3a3', primary: '#f5f5f5', primaryForeground: '#111111', secondary: '#1f1f1f', secondaryForeground: '#f5f5f5', accent: '#3872fa', accentForeground: '#ffffff', border: '#262626', input: '#333333', ring: '#f5f5f5', radius: '0.625rem', fontSans: 'Inter, sans-serif', fontHeading: 'Lexend Deca, Inter, sans-serif', sidebar: '#0c0d10', sidebarForeground: '#d4d4d4', sidebarIconStyle: 'monochrome', uiStyle: 'isomorphic' }) },
  { name: 'Materialize CRM', description: 'Material Design 3 violet #666cff primary, #f7f7f9 elevated canvas, pill active nav, and soft elevated cards.', tokens: themed({ ...defaultLight, background: '#f7f7f9', foreground: '#3b3a4a', card: '#ffffff', cardForeground: '#3b3a4a', muted: '#efeff5', mutedForeground: '#6d6b77', primary: '#666cff', primaryForeground: '#ffffff', secondary: '#eceeff', secondaryForeground: '#4b4fef', accent: '#26c6f9', accentForeground: '#ffffff', border: '#e5e5ea', input: '#d5d5dc', ring: '#666cff', radius: '0.625rem', fontSans: 'Inter, Roboto, sans-serif', fontHeading: 'Inter, sans-serif', sidebar: '#ffffff', sidebarForeground: '#3b3a4a', sidebarIconStyle: 'theme', uiStyle: 'materialize' }, { ...defaultDark, background: '#282a42', foreground: '#e6e6f2', card: '#30334e', cardForeground: '#e6e6f2', muted: '#3b3e5c', mutedForeground: '#a6a8c3', primary: '#666cff', primaryForeground: '#ffffff', secondary: '#3b3e5c', secondaryForeground: '#e6e6f2', accent: '#26c6f9', accentForeground: '#1f2136', border: '#464964', input: '#464964', ring: '#666cff', radius: '0.625rem', fontSans: 'Inter, Roboto, sans-serif', fontHeading: 'Inter, sans-serif', sidebar: '#30334e', sidebarForeground: '#e6e6f2', sidebarIconStyle: 'theme', uiStyle: 'materialize' }) },
  { name: 'Velzon Corporate', description: 'Deep royal navy #405189 sidebar, #f3f3f9 canvas, Velzon teal #0ab39c accents, and crisp 4px enterprise panels.', tokens: themed({ ...defaultLight, background: '#f3f3f9', foreground: '#212529', card: '#ffffff', cardForeground: '#212529', muted: '#f3f6f9', mutedForeground: '#878a99', primary: '#405189', primaryForeground: '#ffffff', secondary: '#e9ebec', secondaryForeground: '#405189', accent: '#0ab39c', accentForeground: '#ffffff', border: '#e9ebec', input: '#ced4da', ring: '#405189', radius: '0.25rem', fontSans: 'Poppins, Inter, sans-serif', fontHeading: 'Poppins, sans-serif', sidebar: '#405189', sidebarForeground: '#abb9e8', sidebarIconStyle: 'monochrome', uiStyle: 'velzon' }, { ...defaultDark, background: '#1a1d21', foreground: '#ced4da', card: '#212529', cardForeground: '#ced4da', muted: '#292e32', mutedForeground: '#878a99', primary: '#5667a8', primaryForeground: '#ffffff', secondary: '#292e32', secondaryForeground: '#ced4da', accent: '#0ab39c', accentForeground: '#ffffff', border: '#2e3338', input: '#32383e', ring: '#0ab39c', radius: '0.25rem', fontSans: 'Poppins, Inter, sans-serif', fontHeading: 'Poppins, sans-serif', sidebar: '#212529', sidebarForeground: '#abb9e8', sidebarIconStyle: 'monochrome', uiStyle: 'velzon' }) },
  { name: 'Vuexy SaaS', description: 'Vibrant #7367f0 purple gradient glowing nav pills, floating white sidebar, #f8f7fa canvas, and plush SaaS cards.', tokens: themed({ ...defaultLight, background: '#f8f7fa', foreground: '#444050', card: '#ffffff', cardForeground: '#444050', muted: '#f3f2f7', mutedForeground: '#6d6b77', primary: '#7367f0', primaryForeground: '#ffffff', secondary: '#efedfd', secondaryForeground: '#5e50ee', accent: '#28c76f', accentForeground: '#ffffff', border: '#e6e6eb', input: '#d1d0d4', ring: '#7367f0', radius: '0.5rem', fontSans: 'Public Sans, Inter, sans-serif', fontHeading: 'Public Sans, sans-serif', sidebar: '#ffffff', sidebarForeground: '#444050', sidebarIconStyle: 'theme', uiStyle: 'vuexy' }, { ...defaultDark, background: '#25293c', foreground: '#cfd3ec', card: '#2f3349', cardForeground: '#cfd3ec', muted: '#383d58', mutedForeground: '#999db8', primary: '#7367f0', primaryForeground: '#ffffff', secondary: '#383d58', secondaryForeground: '#cfd3ec', accent: '#28c76f', accentForeground: '#1a1d2b', border: '#434968', input: '#434968', ring: '#7367f0', radius: '0.5rem', fontSans: 'Public Sans, Inter, sans-serif', fontHeading: 'Public Sans, sans-serif', sidebar: '#2f3349', sidebarForeground: '#cfd3ec', sidebarIconStyle: 'theme', uiStyle: 'vuexy' }) },
  { name: 'Metronic Tailwind Demo 1', description: 'Ultra-clean #fefefe canvas, refined #f1f1f4 borders, electric #1b84ff blue primary, and Tailwind Pro cards.', tokens: themed({ ...defaultLight, background: '#f9f9f9', foreground: '#071437', card: '#ffffff', cardForeground: '#071437', muted: '#f5f6f8', mutedForeground: '#78829d', primary: '#1b84ff', primaryForeground: '#ffffff', secondary: '#eff6ff', secondaryForeground: '#1b84ff', accent: '#17c653', accentForeground: '#ffffff', border: '#f1f1f4', input: '#dbdfe9', ring: '#1b84ff', radius: '0.75rem', fontSans: 'Inter, sans-serif', fontHeading: 'Inter, sans-serif', sidebar: '#ffffff', sidebarForeground: '#4b5675', sidebarIconStyle: 'theme', uiStyle: 'metronic-tailwind' }, { ...defaultDark, background: '#0f1014', foreground: '#f5f5f5', card: '#111217', cardForeground: '#f5f5f5', muted: '#1b1c22', mutedForeground: '#9a9cae', primary: '#1b84ff', primaryForeground: '#ffffff', secondary: '#172331', secondaryForeground: '#1b84ff', accent: '#17c653', accentForeground: '#0f1014', border: '#26272f', input: '#363843', ring: '#1b84ff', radius: '0.75rem', fontSans: 'Inter, sans-serif', fontHeading: 'Inter, sans-serif', sidebar: '#0f1014', sidebarForeground: '#b5b7c8', sidebarIconStyle: 'theme', uiStyle: 'metronic-tailwind' }) },
];

function validateMode(input, base) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Object.assign(new Error('Theme tokens must be an object'), { status: 400 });
  const next = { ...base };
  for (const key of tokenKeys) {
    if (input[key] === undefined) continue;
    const value = String(input[key]).trim();
    const valid = colorKeys.has(key) ? safeColor.test(value) : key === 'radius' ? safeSize.test(value) : key === 'sidebarIconStyle' ? ['colored', 'theme', 'monochrome'].includes(value) : key === 'uiStyle' ? validUiStyles.includes(value) : safeFont.test(value);
    if (!valid) throw Object.assign(new Error(`Invalid theme token: ${key}`), { status: 400 });
    next[key] = value;
  }
  return next;
}

function validateTokens(input, base = themed(defaultLight, defaultDark)) {
  const normalized = input?.light || input?.dark ? input : { light: input, dark: input };
  const normalizedBase = base?.light || base?.dark ? base : { light: base, dark: base };
  return {
    light: validateMode(normalized.light || {}, normalizedBase.light || defaultLight),
    dark: validateMode(normalized.dark || normalized.light || {}, normalizedBase.dark || defaultDark)
  };
}

let initialized = false;
async function ensureThemeTables(prisma) {
  if (initialized) return;
  initialized = true;
}

module.exports = { tokenKeys, presets, defaultTokens: themed(defaultLight, defaultDark), validateTokens, ensureThemeTables };
