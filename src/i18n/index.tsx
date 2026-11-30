import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import en from './locales/en'
import ja from './locales/ja'
import zh from './locales/zh-Hant'
import { galleryConfig } from '../gallery/config.ts'

export type Messages = typeof en
const dictionaries: Record<'en' | 'ja' | 'zh-Hant', Messages> = { en, ja, 'zh-Hant':zh }
type Locale = keyof typeof dictionaries
const I18n = createContext({
  locale:galleryConfig.defaultLocale, setLocale:(_locale:Locale)=>{}, t:en,
})
export function I18nProvider({ children, initialLocale = galleryConfig.defaultLocale }: {children:ReactNode; initialLocale?:Locale}) {
  const [locale,setLocale] = useState<Locale>(initialLocale)
  useEffect(() => {
    document.documentElement.lang = locale
    document.title = galleryConfig.siteName
  },[locale])
  return <I18n.Provider value={{locale,setLocale,t:dictionaries[locale]}}>{children}</I18n.Provider>
}
export const useI18n = () => useContext(I18n)

export function formatMessage(template: string, ...values: (string | number)[]): string {
  return template.replace(/\{(\d+)\}/g, (match, index: string) => String(values[Number(index)] ?? match))
}
