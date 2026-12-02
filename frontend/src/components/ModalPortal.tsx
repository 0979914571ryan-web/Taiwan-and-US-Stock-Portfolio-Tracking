import React, { useEffect } from 'react'
import { createPortal } from 'react-dom'

let activeModalCount = 0
let savedBodyOverflow = ''

/**
 * 將彈窗直接掛載至 document.body，確保不受任何父層 CSS transform/overflow/z-index 影響，
 * 永遠精準置中於目前視窗中央（適用手機、平板、電腦），並自動鎖定背景頁面捲動。
 */
export const ModalPortal: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  useEffect(() => {
    if (typeof document === 'undefined') return
    if (activeModalCount === 0) {
      savedBodyOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
    }
    activeModalCount += 1
    return () => {
      activeModalCount = Math.max(0, activeModalCount - 1)
      if (activeModalCount === 0) {
        document.body.style.overflow = savedBodyOverflow
      }
    }
  }, [])

  if (typeof document === 'undefined') return null
  return createPortal(children, document.body)
}
