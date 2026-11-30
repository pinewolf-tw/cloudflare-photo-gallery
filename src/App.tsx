import { Link, Navigate, Route, Routes } from 'react-router'
import { GalleryAdmin } from './components/AdminGalleryMock'
import { Gallery } from './pages/Gallery'
import { GallerySubmit } from './pages/GallerySubmit'
import { useI18n } from './i18n'
import { galleryConfig } from './gallery/config.ts'

export default function App() {
  const { locale, setLocale, t } = useI18n()
  return <>
    <header className="border-b border-white/15">
      <nav className="mx-auto flex max-w-6xl flex-wrap items-center gap-5 p-4" aria-label={t.nav.gallery}>
        <Link className="mr-auto text-xl font-semibold" to="/gallery/">{galleryConfig.siteName}</Link>
        <Link to="/gallery/">{t.nav.gallery}</Link>
        <Link to="/gallery/submit/">{t.gallery.uploadPhoto}</Link>
        <label>{t.nav.language} <select className="bg-navy-900 p-1" value={locale} onChange={(event) => {
          const value = event.target.value
          if (value === 'en' || value === 'zh-Hant' || value === 'ja') setLocale(value)
        }}>
          <option value="en">English</option><option value="zh-Hant">繁體中文</option><option value="ja">日本語</option>
        </select></label>
      </nav>
    </header>
    <Routes>
      <Route path="/" element={<Navigate to="/gallery/" replace />} />
      <Route path="/gallery/" element={<Gallery />} />
      <Route path="/gallery/submit/" element={<GallerySubmit />} />
      <Route path="/admin/" element={<main className="mx-auto max-w-6xl p-4"><GalleryAdmin /></main>} />
      <Route path="*" element={<Navigate to="/gallery/" replace />} />
    </Routes>
  </>
}
