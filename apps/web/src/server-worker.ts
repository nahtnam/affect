import handler, { createServerEntry } from '@tanstack/react-start/server-entry'

export default createServerEntry({
  fetch(request, options) {
    return Promise.resolve(handler.fetch(request, options)).then((response) => {
      const result = new Response(response.body, response)
      result.headers.set('X-Content-Type-Options', 'nosniff')
      result.headers.set('X-Frame-Options', 'SAMEORIGIN')

      return result
    })
  },
})
