import { it } from 'node:test'
import assert from 'node:assert/strict'
import { parseJsonApiQuery, serializeJsonApiQuery } from '../plugins/core/lib/querying-writing/connectors-query-parser.js'
import { extractQueryString } from '../plugins/core/connectors/lib/connector-core.js'

it('distinguishes an omitted include from an explicitly empty include', () => {
  for (const query of ['', 'sort=name', 'fields[items]=name']) assert.equal(Object.hasOwn(parseJsonApiQuery(query), 'include'), false)
  for (const query of ['include=', 'include', 'include=items&include=']) assert.deepEqual(parseJsonApiQuery(query).include, [])
  assert.deepEqual(parseJsonApiQuery('include=&include=items').include, ['items'])
})

it('round-trips explicit empty includes without serializing absent includes or empty sort arrays', () => {
  for (const include of [[], '']) {
    const query = serializeJsonApiQuery({ include, sort: [] })
    assert.equal(query, 'include=')
    assert.deepEqual(parseJsonApiQuery(query).include, [])
  }
  for (const query of [{}, { include: undefined }, { sort: [] }]) assert.equal(serializeJsonApiQuery(query), '')
})

it('splits a URL at its first question mark and preserves the complete query', () => {
  assert.equal(extractQueryString('/api/countries?filter[name]=Who?%20Why'), 'filter[name]=Who?%20Why')
  assert.equal(extractQueryString('/api/countries'), '')
})

it('preserves fractional pagination for the integer validator', () => {
  assert.deepEqual(parseJsonApiQuery('page[size]=1.5&page[number]=2.5').page, { size: 1.5, number: 2.5 })
})

it('keeps numeric-looking opaque cursors unchanged through a link round trip', () => {
  for (const page of [{ after: '000123' }, { before: '9007199254740993' }, { after: '001.50' }]) {
    assert.deepEqual(parseJsonApiQuery(serializeJsonApiQuery({ page })).page, page)
  }
})

it('preserves literal map keys without changing object prototypes', () => {
  for (const [parameter, member] of [['filter', 'filters'], ['fields', 'fields']]) {
    const result = parseJsonApiQuery(`${parameter}[__proto__]=name&${parameter}[constructor]=value`)[member]
    assert.equal(Object.getPrototypeOf(result), Object.prototype)
    assert.equal(Object.hasOwn(result, '__proto__'), true)
    assert.equal(Object.getOwnPropertyDescriptor(result, '__proto__').value, 'name')
    assert.equal(result.constructor, 'value')
    assert.deepEqual(parseJsonApiQuery(serializeJsonApiQuery({ [member]: result }))[member], result)
  }
  // A page member is one of size, number, after and before: these names are refused before any page object is built.
  for (const key of ['__proto__', 'constructor']) {
    assert.throws(() => parseJsonApiQuery(`page[${key}]=name`), { code: 'REST_API_PAYLOAD', parameter: `page[${key}]` })
  }
  assert.equal(Object.prototype.name, undefined)
})

it('rejects retired controls while preserving the same names in filter data', () => {
  for (const name of ['simplified', 'simplifiedApi', 'simplifiedTransport', 'returnFullRecord', 'returnRecordApi', 'returnRecordTransport', 'isTransport']) {
    // A removed parameter is one the API no longer reads: 400 at that parameter, as any other.
    assert.throws(() => parseJsonApiQuery(`${name}=true`), {
      code: 'REST_API_PAYLOAD',
      statusCode: 400,
      parameter: name,
      message: `Query parameter '${name}' was removed: HTTP responses are always JSON:API documents; remove it`
    })
    assert.deepEqual(parseJsonApiQuery(`filter[${name}]=value`).filters, { [name]: 'value' })
  }
})

it('uses the final occurrence for repeated map keys and preserves empty values', () => {
  const query = parseJsonApiQuery('filter[name]=first&filter[name]=&fields[countries]=name&fields[countries]=')
  assert.deepEqual(query.filters, { name: '' })
  assert.deepEqual(query.fields, { countries: '' })
})

it('round-trips explicit nulls, empty lists, embedded commas and typed filter values', () => {
  const filters = { absent: null, empty: [], members: ['one,two', 'null', 0, false, null], object: { nested: [1, null] }, literal: 'null', quoted: '[1,2]' }
  const query = serializeJsonApiQuery({ filters })
  assert.equal(new URLSearchParams(query).get('filter[absent][json]'), 'null')
  assert.deepEqual(parseJsonApiQuery(query).filters, filters)
  assert.deepEqual(parseJsonApiQuery('filter[value][json]=false&filter[number][json]=0').filters, { value: false, number: 0 })
})

it('rejects malformed typed filters and retains final-occurrence/prototype rules', () => {
  for (const value of ['', 'undefined', '[1,', 'NaN']) assert.throws(() => parseJsonApiQuery(new URLSearchParams({ 'filter[value][json]': value }).toString()), { code: 'REST_API_PAYLOAD', statusCode: 400 })
  assert.deepEqual(parseJsonApiQuery('filter[name]=first&filter[name][json]=null').filters, { name: null })
  assert.deepEqual(parseJsonApiQuery('filter[name][json]=null&filter[name]=null').filters, { name: 'null' })
  const filters = parseJsonApiQuery('filter[__proto__][json]=null').filters
  assert.equal(Object.getPrototypeOf(filters), Object.prototype)
  assert.equal(Object.hasOwn(filters, '__proto__'), true)
  assert.equal(Object.getOwnPropertyDescriptor(filters, '__proto__').value, null)
})

it('keeps empty and non-numeric page values as text for the page contract', () => {
  assert.deepEqual(parseJsonApiQuery('page[size]=&page[number]=%20').page, { size: '', number: ' ' })
  assert.deepEqual(parseJsonApiQuery('page[size]=abc&page[number]=1e1').page, { size: 'abc', number: 10 })
  assert.deepEqual(parseJsonApiQuery('page[after]=7').page, { after: '7' })
})

it('refuses a reserved parameter family it does not read, naming the parameter, and leaves other names to the application', () => {
  const unknown = key => `Unknown query parameter '${key}'; this API reads include, sort, filter[...], fields[...] and page[...]`
  const unnamed = (key, family) => `Query parameter '${key}' needs a name in its brackets, such as ${family}[name]`
  for (const [query, parameter, message] of [
    ['filters[status]=draft', 'filters[status]', unknown('filters[status]')],
    ['includes=author', 'includes', unknown('includes')],
    ['sort=name&q=x', 'q', unknown('q')],
    ['fields=title', 'fields', unnamed('fields', 'fields')],
    ['filter=x', 'filter', unnamed('filter', 'filter')],
    ['page=2', 'page', unnamed('page', 'page')],
    ['filter[]=x', 'filter[]', unnamed('filter[]', 'filter')],
    ['fields[]=name', 'fields[]', unnamed('fields[]', 'fields')],
    ['page[]=1', 'page[]', unnamed('page[]', 'page')],
    ['include[books]=x', 'include[books]', "Query parameter 'include[books]' takes no brackets; use include=a,b"]
  ]) {
    assert.throws(() => parseJsonApiQuery(query), error => {
      assert.equal(error.code, 'REST_API_PAYLOAD', query)
      assert.equal(error.statusCode, 400, query)
      assert.equal(error.parameter, parameter, query)
      assert.equal(error.message, message, query)
      return true
    }, query)
  }
  // Names with a character outside a-z are implementation-specific and stay the application's.
  for (const query of ['utm_source=x', '_t=1', 'pageSizeLimit=1000', 'Filter[x]=1', 'x-y=1']) {
    assert.deepEqual(parseJsonApiQuery(`${query}&sort=name`).sort, ['name'], query)
  }
})

it('refuses a page member the API does not read with 400 at that member, and passes the four it reads', () => {
  for (const key of ['offset', 'limit', 'cursor', 'sizes']) {
    assert.throws(() => parseJsonApiQuery(`page[size]=2&page[${key}]=1`), {
      code: 'REST_API_PAYLOAD',
      statusCode: 400,
      parameter: `page[${key}]`,
      message: `Unknown page parameter page[${key}]; use page[size] with page[number], page[after] or page[before].`
    })
  }
  assert.deepEqual(parseJsonApiQuery('page[size]=2&page[number]=3').page, { size: 2, number: 3 })
  assert.deepEqual(parseJsonApiQuery('page[after]=a&page[before]=b').page, { after: 'a', before: 'b' })
})

it('refuses the removed input names in a query string', () => {
  for (const name of ['inputRecord', 'inputRecords']) {
    assert.throws(() => parseJsonApiQuery(`${name}=1&sort=name`), error => {
      assert.deepEqual([error.code, error.statusCode, error.parameter], ['REST_API_PAYLOAD', 400, name])
      // In HTTP words, at the parameter: the programmatic remedy (data or document) means nothing in a URL.
      const message = `Query parameter '${name}' was removed: send the ${name === 'inputRecords' ? 'records' : 'record'} as the request body's JSON:API document; remove it`
      assert.equal(error.message, message)
      return true
    })
  }
})

it('serializes a Date filter as its ISO text, and a list holding one as JSON', () => {
  assert.equal(serializeJsonApiQuery({ filters: { since: new Date(0) } }), 'filter%5Bsince%5D=1970-01-01T00%3A00%3A00.000Z')
  assert.deepEqual(parseJsonApiQuery(serializeJsonApiQuery({ filters: { since: new Date(0) } })).filters, { since: '1970-01-01T00:00:00.000Z' })
  assert.deepEqual(parseJsonApiQuery(serializeJsonApiQuery({ filters: { during: [new Date(0), new Date(1000)] } })).filters,
    { during: ['1970-01-01T00:00:00.000Z', '1970-01-01T00:00:01.000Z'] })
  assert.equal(serializeJsonApiQuery({ page: { after: new Date(0) } }), 'page%5Bafter%5D=1970-01-01T00%3A00%3A00.000Z')
})
