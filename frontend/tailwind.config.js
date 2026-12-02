/** @type {import('tailwindcss').Config} */
export default {
  darkMode: 'class',
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        // 台股紅漲綠跌配色
        up: {
          DEFAULT: '#EF4444',
          light: '#F87171',
          dark: '#DC2626',
        },
        down: {
          DEFAULT: '#10B981',
          light: '#34D399',
          dark: '#059669',
        },
        surface: {
          dark: '#0B1120',
          cardDark: '#131C31',
          elevatedDark: '#1A2540',
        },
      },
      fontFamily: {
        sans: ['Inter', 'Noto Sans TC', 'system-ui', 'sans-serif'],
      },
    },
  },
  plugins: [],
}
