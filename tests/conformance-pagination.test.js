import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createConformanceFixture } from './fixtures/conformance.js'
import { createSchemaEnrichmentApi } from './fixtures/api-configs.js'
import { storageMode } from './helpers/storage-mode.js'
import { parseJsonApiQuery } from '../plugins/core/lib/querying-writing/connectors-query-parser.js'
import { RestApiValidationError } from '../lib/rest-api-errors.js'

const fromLink = link => parseJsonApiQuery(new URL(link, 'http://test.invalid').search.slice(1))

for (const counts of [true, false]) {
  describe(`Shared pagination, counts=${counts} (${storageMode.mode})`, () => {
    let fixture, items
    const queries = []
    const capture = event => queries.push(event.sql)
    before(async () => {
      fixture = await createConformanceFixture({
        createApi: createSchemaEnrichmentApi,
        tables: { items: 'schema_enrichment_items' },
        apiOptions: { resourceOptions: { queryDefaultLimit: 2, queryMaxLimit: 3, enablePaginationCounts: counts } }
      })
      items = fixture.api.resources.items
      fixture.knex.on('query', capture)
    })
    beforeEach(async () => {
      await fixture.reset()
      for (let index = 1; index <= 7; index++) await fixture.seed('items', { name: `Item ${index}` })
      queries.length = 0
    })
    after(async () => { fixture?.knex.off('query', capture); await fixture?.close() })
    const query = page => items.query({ queryParams: { sort: ['id'], fields: { items: 'name' }, ...(page ? { page } : {}) } })
    const countQueries = () => queries.filter(sql => /\bcount\s*\(/i.test(sql)).length

    it('marks the capped default page and links the rows past it, without a count', async () => {
      for (const page of [undefined, {}]) {
        const result = await query(page)
        assert.deepEqual(result.data.map(row => row.id), ['1', '2'])
        assert.deepEqual(result.meta?.pagination, { pageSize: 2, hasMore: true, cursor: { next: 'id:2' } })
        assert.deepEqual(fromLink(result.links.next).page, { after: 'id:2', size: 2 })
        assert.doesNotMatch(decodeURIComponent(result.links.self), /page\[/)
      }
      assert.equal(countQueries(), 0)
    })

    it('says no more rows follow a default page that holds exactly every row', async () => {
      await fixture.reset()
      const ids = []
      for (const name of ['First', 'Second']) ids.push((await fixture.seed('items', { name })).id)
      for (const format of ['jsonapi', 'plain']) {
        const result = await items.query({ format, queryParams: { sort: ['id'] } })
        assert.deepEqual(result.data.map(row => row.id), ids)
        assert.deepEqual(result.meta.pagination, { pageSize: 2, hasMore: false })
        assert.equal(result.links.next, undefined)
      }
    })

    it('reads the default page in one statement at 7 and at 300 rows, and its links reach every row', async () => {
      const unpaged = () => fixture.measure(() => items.query({ format: 'plain', queryParams: { sort: ['id'] } }))
      const small = await unpaged()
      await items.postMany({
        returning: 'minimal',
        document: { data: Array.from({ length: 293 }, (_, index) => ({ type: 'items', id: String(index + 8), attributes: { name: `Item ${index + 8}` } })) }
      })
      const large = await unpaged()
      assert.equal(small.statements, 1)
      assert.equal(large.statements, small.statements)
      for (const { result } of [small, large]) {
        assert.equal(result.data.length, 2)
        assert.equal(result.meta.pagination.hasMore, true)
      }
      const seen = large.result.data.map(row => row.id)
      let next = large.result.links.next
      while (next) {
        const result = await items.query({ queryParams: fromLink(next) })
        seen.push(...result.data.map(row => row.id))
        next = result.links.next
      }
      assert.equal(new Set(seen).size, 300)
      assert.equal(seen.length, 300)
    })

    it('caps cursor pages and follows their links without issuing counts', async () => {
      let result = await query({ size: 100 })
      const seen = []
      for (let index = 0; index < 3; index++) {
        seen.push(...result.data.map(row => row.id))
        assert.equal(result.meta.pagination.pageSize, 3)
        assert.equal(result.meta.pagination.total, undefined)
        assert.equal(result.meta.pagination.hasMore, index < 2)
        if (!result.links.next) break
        const next = fromLink(result.links.next)
        assert.equal(next.page.size, 3)
        assert.equal(next.page.number, undefined)
        result = await items.query({ queryParams: next })
      }
      assert.deepEqual(seen, ['1', '2', '3', '4', '5', '6', '7'])
      assert.equal(countQueries(), 0)
    })

    for (const [page, expected] of [
      [{ number: 2 }, ['3', '4']],
      [{ number: 2, size: 100 }, ['4', '5', '6']],
      [{ number: 8, size: 1 }, []]
    ]) {
      it(`uses offset page ${JSON.stringify(page)} with the selected count policy`, async () => {
        const result = await query(page)
        const size = page.size === 100 ? 3 : page.size || 2
        assert.deepEqual(result.data.map(row => row.id), expected)
        assert.equal(result.meta.pagination.page, page.number)
        assert.equal(result.meta.pagination.pageSize, size)
        assert.equal(result.meta.pagination.total, counts ? 7 : undefined)
        assert.equal(result.meta.pagination.pageCount, counts ? Math.ceil(7 / size) : undefined)
        assert.equal(countQueries(), counts ? 1 : 0)
        // Without counts, one extra row answers hasMore and the next link.
        assert.equal(result.meta.pagination.hasMore, page.number * size < 7)
        assert.equal(result.links.next !== undefined, page.number * size < 7)
        assert.deepEqual(fromLink(result.links.self).page, { number: page.number, size })
      })
    }

    it('uses the default size for forward and backward cursor boundaries', async () => {
      const forward = await query({ after: 'id:3' })
      assert.deepEqual(forward.data.map(row => row.id), ['4', '5'])
      assert.deepEqual(fromLink(forward.links.next).page, { after: 'id:5', size: 2 })
      const backward = await query({ before: 'id:6' })
      assert.deepEqual(backward.data.map(row => row.id), ['4', '5'])
      assert.deepEqual(fromLink(backward.links.next).page, { before: 'id:4', size: 2 })
      const previous = await items.query({ queryParams: fromLink(backward.links.next) })
      assert.deepEqual(previous.data.map(row => row.id), ['2', '3'])
      assert.equal(countQueries(), 0)
    })

    it('pages forward and backward in ID order when the query names no sort', async () => {
      const unsorted = page => items.query({ queryParams: { fields: { items: 'name' }, page } })
      const pages = []
      let result = await unsorted({ size: 2 })
      for (let index = 0; index < 4; index++) {
        pages.push(result.data.map(row => row.id))
        if (!result.links?.next) break
        // The meta cursor and the next link name the page's last record.
        assert.equal(result.meta.pagination.cursor.next, `id:${result.data.at(-1).id}`)
        assert.equal(fromLink(result.links.next).page.after, result.meta.pagination.cursor.next)
        result = await items.query({ queryParams: fromLink(result.links.next) })
      }
      assert.deepEqual(pages, [['1', '2'], ['3', '4'], ['5', '6'], ['7']])
      const backward = await unsorted({ before: 'id:6', size: 2 })
      assert.deepEqual(backward.data.map(row => row.id), ['4', '5'])
      const previous = await items.query({ queryParams: fromLink(backward.links.next) })
      assert.deepEqual(previous.data.map(row => row.id), ['2', '3'])
      assert.equal(countQueries(), 0)
    })

    it('returns empty cursor pages without a next link or count, linking back to the first page', async () => {
      for (const page of [{ after: 'id:7' }, { before: 'id:1' }]) {
        const result = await query(page)
        assert.deepEqual(result.data, [])
        assert.equal(result.meta.pagination.pageSize, 2)
        assert.equal(result.meta.pagination.hasMore, false)
        assert.equal(result.links?.next, undefined)
        assert.deepEqual(fromLink(result.links.first).page, { size: 2 })
        assert.deepEqual(fromLink(result.links.self).page, { ...page, size: 2 })
      }
      assert.equal(countQueries(), 0)
    })

    if (counts) {
      it('links a numbered page past the end back to the last page that holds rows', async () => {
        const result = await query({ number: 50, size: 2 })
        assert.deepEqual(result.data, [])
        assert.equal(result.meta.pagination.pageCount, 4)
        assert.deepEqual(fromLink(result.links.prev).page, { number: 4, size: 2 })
        assert.deepEqual(fromLink(result.links.last).page, { number: 4, size: 2 })
        assert.equal(result.links.next, undefined)
        // Inside the range, prev is the page before.
        assert.deepEqual(fromLink((await query({ number: 3, size: 2 })).links.prev).page, { number: 2, size: 2 })
      })
    }

    for (const direction of ['after', 'before']) {
      it(`rejects malformed ${direction} cursor syntax before SQL with a typed error`, async () => {
        for (const [cursor, reason] of [
          ['invalid', "missing ':' between field and value"],
          ['id:%invalid', "the value of 'id' is not valid percent-encoding"],
          ['id:1,id:2', "field 'id' appears twice"],
          [':1', "a value has no field name before ':'"]
        ]) {
          await assert.rejects(query({ [direction]: cursor }), error => {
            assert.ok(error instanceof RestApiValidationError)
            assert.equal(error.message, `Invalid cursor format in page[${direction}] parameter`)
            assert.deepEqual(error.details.fields, [`queryParams.page.${direction}`])
            assert.equal(error.details.violations[0].rule, 'invalid_cursor')
            // One statement of the fault, and where a valid cursor comes from.
            assert.equal(error.details.violations[0].message,
              `page[${direction}] is not a cursor this API issued (${reason}); use meta.pagination.cursor.next or links.next from the previous page`)
            return true
          })
        }
        assert.deepEqual(queries, [])
      })
    }

    // Cursor values reach WHERE comparisons as bound values, never as SQL text.
    it('compares cursor values holding SQL as data and ignores cursor fields outside the sort', async () => {
      const byName = page => items.query({ queryParams: { sort: ['name'], fields: { items: 'name' }, page } })
      for (const value of ["Item 3' OR '1'='1", "Item 3\\'; DELETE FROM schema_enrichment_items; --", 'Item 3" OR 1=1 /*']) {
        const result = await byName({ size: 2, after: `name:${encodeURIComponent(value)},id:3` })
        assert.deepEqual(result.data.map(row => row.id), ['4', '5'], value)
        const backward = await byName({ size: 2, before: `name:${encodeURIComponent(value)},id:3` })
        assert.deepEqual(backward.data.map(row => row.id), ['2', '3'], value)
      }
      // A megabyte cursor binds one value; it still sorts between Item 3 and Item 4.
      const large = await byName({ size: 2, after: `name:Item 3${'z'.repeat(1024 * 1024)},id:3` })
      assert.deepEqual(large.data.map(row => row.id), ['4', '5'])
      // A field the sort does not name is not compared, whatever it holds.
      const extra = await query({ size: 2, after: `id:3,amount:${encodeURIComponent("x' OR 1=1 --")},name:${encodeURIComponent('Item 7')}` })
      assert.deepEqual(extra.data.map(row => row.id), ['4', '5'])
      assert.equal(await fixture.count('items'), 7)
      queries.length = 0
      await assert.rejects(byName({ size: 2, after: `amount:${encodeURIComponent("x' OR 1=1 --")},id:3` }), error => {
        assert.ok(error instanceof RestApiValidationError)
        assert.equal(error.message, "Cursor is missing a value for sort field 'name'.")
        assert.equal(error.details.violations[0].rule, 'missing_cursor_value')
        assert.deepEqual(error.details.fields, ['queryParams.page.after'])
        assert.equal(error.details.violations[0].field, 'queryParams.page.after')
        assert.equal(error.details.violations[0].message,
          "page[after] has no value for sort field 'name': this cursor was made for another sort; request the first page again with this sort.")
        return true
      })
      assert.deepEqual(queries, [])
    })

    it('rejects invalid sizes, page numbers and conflicting modes before SQL', async () => {
      for (const page of [
        { size: 0 }, { size: -1 }, { size: 1.5 }, { number: 0 }, { number: 1.5 },
        // Pages whose offset, (number - 1) * size, is past the safe integers.
        { number: 1e300 }, { number: Number.MAX_SAFE_INTEGER, size: 3 }, { number: Number.MAX_SAFE_INTEGER },
        { number: 1, after: 'id:1' }, { number: 1, before: 'id:2' },
        { after: 'id:1', before: 'id:2' }, { after: '' }, { before: ' ' }
      ]) await assert.rejects(query(page), error => error instanceof RestApiValidationError, JSON.stringify(page))
      assert.deepEqual(queries, [])
    })

    it('reads the last page whose offset is a safe integer, and names queryParams.page.number when past it', async () => {
      // (last - 1) * 3 is 9007199254740990; one page further is past Number.MAX_SAFE_INTEGER.
      const last = Math.floor(Number.MAX_SAFE_INTEGER / 3) + 1
      const result = await query({ number: last, size: 3 })
      assert.deepEqual(result.data, [])
      assert.equal(result.meta.pagination.page, last)
      await assert.rejects(query({ number: last + 1, size: 3 }), error => {
        assert.ok(error instanceof RestApiValidationError)
        assert.deepEqual(error.details.fields, ['queryParams.page.number'])
        assert.equal(error.details.violations[0].rule, 'max_value')
        return true
      })
    })
  })
}
