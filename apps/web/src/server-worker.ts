import handler, { createServerEntry } from '@tanstack/react-start/server-entry'

// The stack supplies this origin at build time. Request headers cannot select a stage.
const previewOrigin =
  /^https:\/\/(?<project>[a-z][a-z0-9]*(?:-[a-z0-9]+)*)-pr-[1-9]\d{0,8}\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/u

const project = previewOrigin.exec(import.meta.env.VITE_SITE_URL ?? '')?.groups?.['project']
const preview = project !== undefined && project.length <= 40 && !/-pr-\d+$/u.test(project)

export default createServerEntry({
  fetch(request, options) {
    return Promise.resolve(handler.fetch(request, options)).then((response) => {
      const result = new Response(response.body, response)
      result.headers.set('X-Content-Type-Options', 'nosniff')
      result.headers.set('X-Frame-Options', 'SAMEORIGIN')

      if (preview && /^text\/html\s*(?:;|$)/iu.test(result.headers.get('Content-Type') ?? '')) {
        result.headers.set('X-Robots-Tag', 'noindex')
      }

      return result
    })
  },
})
