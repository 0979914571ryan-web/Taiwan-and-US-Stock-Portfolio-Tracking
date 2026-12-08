import React, { createContext, useContext, useEffect, useState } from 'react'

export type ThemeStyle =
  | 'dark'
  | 'light'
  | 'midnight'
  | 'sky'
  | 'fashion'
  | 'rose'
  | 'cyberpunk'
  | 'sand'
type Theme = 'dark' | 'light'

interface ThemeContextValue {
  theme: Theme
  themeStyle: ThemeStyle
  toggleTheme: () => void
  setTheme: (style: ThemeStyle) => void
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: 'dark',
  themeStyle: 'dark',
  toggleTheme: () => {},
  setTheme: () => {},
})

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [themeStyle, setThemeState] = useState<ThemeStyle>(() => {
    let saved: string | null = null
    try {
      saved = localStorage.getItem('portfolio_theme')
    } catch {
      saved = null
    }
    if (saved === 'mint') return 'fashion'
    if (
      saved === 'dark' ||
      saved === 'light' ||
      saved === 'midnight' ||
      saved === 'sky' ||
      saved === 'fashion' ||
      saved === 'rose' ||
      saved === 'cyberpunk' ||
      saved === 'sand'
    ) {
      return saved
    }
    return 'dark'
  })
  const theme: Theme =
    themeStyle === 'light' ||
    themeStyle === 'sand' ||
    themeStyle === 'rose' ||
    themeStyle === 'sky' ||
    themeStyle === 'fashion'
      ? 'light'
      : 'dark'

  useEffect(() => {
    const root = document.documentElement
    root.classList.toggle('dark', theme === 'dark')
    root.dataset.appearance = themeStyle
    try {
      localStorage.setItem('portfolio_theme', themeStyle)
    } catch {
      // ignore storage errors in private browsing / restricted tablet browsers
    }
  }, [theme, themeStyle])

  const setTheme = (style: ThemeStyle) => setThemeState(style)
  const toggleTheme = () => setThemeState(theme === 'dark' ? 'light' : 'dark')

  return (
    <ThemeContext.Provider value={{ theme, themeStyle, toggleTheme, setTheme }}>
      {children}
    </ThemeContext.Provider>
  )
}

export const useTheme = () => useContext(ThemeContext)
