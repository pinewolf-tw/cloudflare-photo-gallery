# Locale coverage

English is the default. Traditional Chinese and Japanese are peer catalogs. Shared keys cover public albums and lightbox, upload and batch editing, errors and validation, moderation, confirmation dialogs, safe previews, cleanup, and retention. Dates in admin lists use the selected locale. The Turnstile widget receives the corresponding supported language code.

TypeScript enforces the catalog shape. Regression tests check every key, nonempty values, equal placeholder sets and absence of hard-coded CJK interface strings outside the dictionaries, apart from the native names of languages in the language menu. UI tests exercise each language. Operation messages and file validation state keep structured keys so switching locale also updates active notices. The protocol and error codes remain stable; public API messages are generic and do not include exception text.

Filenames, photo descriptions, photographer credits, configurable location names, and Access-hosted pages are controlled by users or service operators.
