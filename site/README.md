# Blueprints for Twilio documentation site

This directory holds the documentation site for Blueprints for Twilio and the Visitline working demo. It's a static site built with Astro and Starlight, and it builds to plain HTML, CSS, and a small amount of JavaScript in `dist/`.

The site has its own `package.json` and lockfile, so it installs and builds without the rest of the repository.

## Build and preview

You need Node.js 24 or later.

```sh
cd site
npm ci
npm run build
npm run preview
```

`npm run preview` serves the built site at `http://localhost:4321/`. For live reloading while you edit, use `npm run dev` in place of the build and preview steps.

## Check the build

Run these after `npm run build`:

```sh
npm run check
```

It runs three checks:

- `npm run typecheck` type checks the scripts and tests.
- `npm run check:links` checks every internal link and fragment in `dist/`. It makes no network calls, so it doesn't check external links, with one exception. Links into the project's public repository, `https://github.com/busse/blueprints-for-twilio`, are checked against this working tree, since that repository holds the same files. Each one must name a file or directory that exists here. The check reports how many it checked this way.
- `npm test` checks that every page carries the non-affiliation notice and the trademark rights notice, sets "for Twilio" apart in the header, has exactly one `h1`, and has a title. It also checks that no page uses a word from the avoid list in `test/forbidden-strings.test.ts` and that no built file uses Twilio's red.

The root prose check covers this site's Markdown. From the repository root, run `npm run check:prose`.

## Where things are

| Path | Contents |
|---|---|
| `src/content/docs/` | The pages, as Markdown |
| `src/content/i18n/en.json` | Overrides for a few of Starlight's interface labels |
| `src/styles/theme.css` | The teal accent, the cards, the type pills, the state labels, and the diagram styles |
| `src/components/Footer.astro` | Starlight's footer with the non-affiliation notice and the trademark rights notice added |
| `src/components/SiteTitle.astro` | The header title, with "for Twilio" set smaller and in gray |
| `src/components/SocialIcons.astro` | The links to the main pages in the header, for the home page, which has no side menu |
| `src/notices.ts` | The trademark rights notice, shared by the footer and the tests |
| `public/` | The favicon, and `CNAME`, which names the host GitHub Pages serves the site from |
| `scripts/` | The link check and the helpers the tests share |
| `test/` | The page checks and the forbidden word checks |

## Writing for the site

Every page is written in plain, short sentences, and states only what the repository's own docs state. Anything that isn't built is labeled. Every figure carries its date and what it was measured on.

## Deployment

The site is served by GitHub Pages at https://blueprints.chrisbusse.com, from the root of that host. `.github/workflows/pages.yml` builds `site/` and deploys `dist/` with GitHub's own Pages actions on every push to `main` and when it's run by hand. Its jobs run only in `busse/blueprints-for-twilio`, and are skipped anywhere else.

`public/CNAME` holds the host name, and the build copies it to `dist/CNAME`. The `site` setting in `astro.config.ts` is the same address, so the sitemap and canonical links use it.

## Affiliation and trademarks

This project is independent and is not affiliated with or endorsed by Twilio, and Twilio didn't publish it.

The site follows Twilio's [trademark usage guidelines](https://www.twilio.com/en-us/legal/trademark), read December 11, 2026. It uses Twilio's names in plain text only, with no Twilio logo, no Twilio red, and a favicon of the project's own. The header sets "for Twilio" smaller and in a different color than "Blueprints", so the project's own word is the most prominent. Every page's footer carries the rights notice the guidelines ask for, and it names each Twilio trademark the site uses. When a page starts using another Twilio trademark, add it to `src/notices.ts` and to the same line in the root README.
