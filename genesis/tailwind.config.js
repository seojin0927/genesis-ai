/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        "theme-border": "var(--border)",
        "theme-bg": "var(--background)",
        "theme-bg-secondary": "var(--background-secondary)",
        "theme-fg": "var(--foreground)",
        "theme-fg-muted": "var(--foreground-muted)",
        "theme-accent": "var(--accent)",
        "theme-accent-fg": "var(--accent-foreground)",
      },
      fontFamily: {
        sans: [
          'Inter',
          '-apple-system',
          'BlinkMacSystemFont',
          '"Segoe UI"',
          'Roboto',
          'sans-serif',
        ],
      },
    },
  },
  plugins: [],
}
