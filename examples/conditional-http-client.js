// A refused read keeps the server's explanation: its status and the first JSON:API error's code and detail.
async function readFailure (response) {
  const body = /json/i.test(response.headers.get('Content-Type') ?? '') ? await response.json().catch(() => undefined) : undefined
  const errors = Array.isArray(body?.errors) ? body.errors : []
  const detail = typeof errors[0]?.detail === 'string' ? ` ${errors[0].detail}` : ''
  return Object.assign(new Error(`Read failed: ${response.status}${detail}`), { status: response.status, code: errors[0]?.code, errors })
}

// Read first, let the caller edit, then save against the selected representation.
export async function readForConditionalUpdate (url, { headers = {}, credentials = 'same-origin' } = {}) {
  const selectedHeaders = new Headers(headers)
  selectedHeaders.set('Accept', 'application/vnd.api+json')
  const current = await fetch(url, { headers: selectedHeaders, credentials })
  if (!current.ok) throw await readFailure(current)
  const etag = current.headers.get('ETag')
  if (!etag) throw new Error('The selected response has no ETag: install the connector with httpValidators: true and, for a cross-origin client, list ETag in CorsPlugin exposedHeaders')
  const document = await current.json()

  return {
    document,
    async save (document) {
      const writeHeaders = new Headers(selectedHeaders)
      writeHeaders.set('Content-Type', 'application/vnd.api+json')
      writeHeaders.set('If-Match', etag)
      // Return the response so the caller can handle 412 without automatic retry.
      return fetch(url, {
        method: 'PATCH',
        credentials,
        headers: writeHeaders,
        body: JSON.stringify(document)
      })
    }
  }
}
