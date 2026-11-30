import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  type MutableRefObject,
} from 'react'

const SCRIPT_ID = 'cloudflare-turnstile-script'
const SCRIPT_URL =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

type TurnstileApi = {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string
      action?: string
      language?: string
      theme: 'dark'
      size: 'flexible'
      callback: (token: string) => void
      'expired-callback': () => void
      'error-callback': () => void
      'timeout-callback': () => void
    },
  ) => string
  reset: (widgetId: string) => void
  remove: (widgetId: string) => void
}

declare global {
  interface Window {
    turnstile?: TurnstileApi
  }
}

let scriptPromise: Promise<TurnstileApi> | null = null

function loadTurnstile() {
  if (window.turnstile) return Promise.resolve(window.turnstile)
  if (scriptPromise) return scriptPromise

  scriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const existingScript = document.getElementById(SCRIPT_ID)
    const script =
      existingScript instanceof HTMLScriptElement
        ? existingScript
        : document.createElement('script')

    const handleLoad = () => {
      if (window.turnstile) resolve(window.turnstile)
      else reject(new Error('Turnstile API did not initialize'))
    }
    const handleError = () => reject(new Error('Turnstile API failed to load'))

    script.addEventListener('load', handleLoad, { once: true })
    script.addEventListener('error', handleError, { once: true })

    if (!existingScript) {
      script.id = SCRIPT_ID
      script.src = SCRIPT_URL
      script.async = true
      script.defer = true
      document.head.append(script)
    }
  }).catch((cause) => {
    scriptPromise = null
    throw cause
  })

  return scriptPromise
}

export type TurnstileHandle = {
  reset: () => void
}

type TurnstileProps = {
  siteKey: string
  action?: string
  language?: 'en' | 'zh-tw' | 'ja'
  onToken: (token: string | null) => void
  onExpired: () => void
  onError: () => void
}

export const Turnstile = forwardRef<TurnstileHandle, TurnstileProps>(
  function Turnstile({ siteKey, action, language, onToken, onExpired, onError }, ref) {
    const containerRef = useRef<HTMLDivElement>(null)
    const widgetIdRef = useRef<string | null>(null)
    const onTokenRef = useLatest(onToken)
    const onExpiredRef = useLatest(onExpired)
    const onErrorRef = useLatest(onError)

    useImperativeHandle(ref, () => ({
      reset() {
        onTokenRef.current(null)
        if (widgetIdRef.current && window.turnstile) {
          window.turnstile.reset(widgetIdRef.current)
        }
      },
    }))

    useEffect(() => {
      let disposed = false
      onTokenRef.current(null)

      void loadTurnstile()
        .then((api) => {
          if (disposed || !containerRef.current) return

          widgetIdRef.current = api.render(containerRef.current, {
            sitekey: siteKey,
            action: action,
            language,
            theme: 'dark',
            size: 'flexible',
            callback: (token) => onTokenRef.current(token),
            'expired-callback': () => {
              onTokenRef.current(null)
              onExpiredRef.current()
            },
            'error-callback': () => {
              onTokenRef.current(null)
              onErrorRef.current()
            },
            'timeout-callback': () => {
              onTokenRef.current(null)
              onExpiredRef.current()
            },
          })
        })
        .catch(() => {
          if (!disposed) onErrorRef.current()
        })

      return () => {
        disposed = true
        if (widgetIdRef.current && window.turnstile) {
          window.turnstile.remove(widgetIdRef.current)
        }
        widgetIdRef.current = null
      }
    }, [action, language, siteKey, onErrorRef, onExpiredRef, onTokenRef])

    return <div ref={containerRef} className="min-h-[65px] w-full" />
  },
)

function useLatest<T>(value: T) {
  const ref = useRef(value) as MutableRefObject<T>
  useEffect(() => {
    ref.current = value
  }, [value])
  return ref
}
