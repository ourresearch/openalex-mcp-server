# LLM Quick Reference

> **Note:**
> This page is optimized for LLM agents and AI applications. For human-readable guides, see the [API reference](/api/) and [Quickstart](/quickstart/).

> [!claude]
> Agents that speak MCP don't need this page: connect to `https://mcp.openalex.org/mcp` and you get search, grouping, profiling, citation traversal and reference checking as tools, each answer with its canonical OQL. See the [AI agent connector](/access/connector/). The reference below is for agents limited to plain HTTP.

> **Field & vocabulary semantics live in Data.** What each entity field *means*, and controlled-vocabulary definitions, are canonical under `/data/` — e.g. the [work attribute dictionary](/data/works/attributes/) and [work types](/data/work-types/). The API reference pages cover endpoint mechanics (filtering, sorting, grouping, syntax).

## Base URL and Authentication

```
Base: https://api.openalex.org
Auth: API key free + strongly recommended (10x the no-key budget); openalex.org/settings/api
      Send as ?api_key=KEY or header: Authorization: Bearer KEY
      No key? Get one for your user in one call: POST https://api.openalex.org/api-keys {"email": "<user's email>"}
      (ask your user for their email first; never invent one: made-up addresses are refused or never activate)
      (we email them a link; the key works once they click it, at $1/day; until then it gets 403 key_not_activated)
Rate: $1/day free usage with key, $0.10/day without; 429 on over-budget or over a per-second limit: all requests 10/s no key, 30/s free key or prepaid, 50/s annual plan; searches with more than 5 AND/OR/NOT 1/s no key, 2/s free key or Member, 5/s Member+ or Partner; filters with more than 10 OR'd topics.id/concepts.id values and semantic search 1/s. The 429 body's "reason" names the limit; GET /rate-limit lists yours under per_second_limits
Corpus: default = curated core (~300M works; ~332M with include_parts=true, which adds back
        pieces of other works like figures, data files and front matter). corpus=all (~450M)
        adds the ~118M-work expansion corpus (formerly "XPAC") and also lists those pieces,
        whatever include_parts says; corpus=expansion selects the expansion alone; each
        work has an is_xpac boolean. (Legacy include_xpac=true = corpus=all; deprecated —
        never combine it with corpus=.) Pulled works (~144K retracted, withdrawn or removed;
        is_pulled) are left out whatever the corpus; include_pulled=true brings them back, and so
        does a filter or group_by on is_pulled / is_retracted.
```

## Entity Endpoints

```
/works          - Hundreds of millions of scholarly documents (articles, books, datasets)
/authors        - Researcher profiles with disambiguated identities
/sources        - Journals, repositories, conferences
/institutions   - Universities, research organizations
/topics         - Subject classifications (4-level hierarchy: domain > field > subfield > topic)
/publishers     - Publishing organizations
/funders        - Funding agencies
/awards         - Research grants (filter by funder.id, funder_award_id, start_year, institution_awarded.id)
/locations      - Every harvested copy of a work, one row per copy (ids like doi:10.7717/peerj.4375, case-sensitive)
```

## Special Endpoints

```
content.openalex.org/works/{id}.pdf - Download PDFs ($0.01 each)
/text/keywords?title=...&abstract=... - OpenAlex keywords (and /text/topics) for any text; use them to pick keywords.id filters ($0.01 each)
POST /references/check {"references": ["<reference as printed>", ...]} - Check 1-100 references: found | uncertain | not_found,
        wrong DOIs, retracted works ($0.001 a reference; needs a key). not_found = not in OpenAlex, never proof it's made up
```

Collections: the user's named lists of entities of any one type, usable as a filter value (the user's own personal key, no credits; see [Collections](/api/collections/) and [recipes](/how-to/collections/)). A collection's `id` is `https://openalex.org/collections/col_xxx`; the short `col_xxx` works anywhere:

```
POST   /collections                         {"display_name", "entity_type": "works", "member_ids": ["W123", ...]} (OpenAlex IDs only)
GET    /collections                         public ones (OpenAlex's, e.g. country groups) + the user's own; filter=access:public | can_edit:true | entity_type:countries, search= (name+description), sort=, group_by=, cursor=*
GET    /collections?filter=can_edit:true&member_ids=W1,W2   which of the user's collections hold them
PATCH  /collections/{id}                    {"access": "shared_by_link"} (or display_name, description)
POST   /collections/{id}/members            {"member_ids": [...]}
DELETE /collections/{id}/members?member_ids=W1,W2
GET    /works?filter=collection:col_xxx     works in a works collection; authorships.author.id:col_xxx etc. for other types
```

Email alerts for new works (the user's own personal key, no credits; see [Alerts](/api/alerts/)):

```
POST   /saved-searches        {"name", "url": "https://api.openalex.org/works?filter=...", "alert": {"frequency": "weekly"}}
GET    /saved-searches?has_alert=true
PATCH  /saved-searches/{id}   {"alert": {"frequency": "monthly"}} or {"alert": null}
DELETE /saved-searches/{id}
```

Errors on both are `{"error", "code", "message"}`; branch on `code`.

## Critical: Two-Step ID Lookup

> **Warning:**
> **Never filter by entity names directly.** Names are ambiguous. Always resolve to IDs first.

```bash
# WRONG - will fail or return wrong results
/works?filter=author_name:Einstein

# CORRECT - two steps
# 1. Get ID
/authors?search=Einstein
# Response: id = "A5012345678"

# 2. Filter by ID
/works?filter=authorships.author.id:A5012345678
```

This applies to: authors, institutions, sources, topics, publishers, funders.

## Query Parameters

```
api_key=        - Free, strongly recommended (get at openalex.org/settings/api)
filter=         - Filter results (see syntax below)
search=         - Full-text search across title/abstract/fulltext, plus keywords a phrase in it names
                  (max 1,500 characters below a Member+ or Partner plan, else 400 "Search query too long";
                  longer: use filter=fulltext.search:..., search.title_and_abstract=, or POST / with OQL)
search.title_abstract_keywords= - Title/abstract text OR keywords the query names (openalex.org's default; /works)
rerank=true     - Reorder the top 100 of a relevance-sorted works search by relevance (+10 credits per reranked page; result 101+ unchanged, at no extra cost)
sort=           - Sort results (e.g., cited_by_count:desc)
per_page=       - Results per page (default: 25, max: 100; 200 still accepted)
page=           - Page number for pagination
sample=         - Random results (e.g., sample=50)
seed=           - Seed for reproducible sampling
select=         - Limit returned fields (e.g., select=id,title)
group_by=       - Aggregate results by a field
corpus=         - core (default) | expansion | all — which works corpus to query (/works only; legacy include_xpac=true = corpus=all, deprecated)
include_parts=  - true adds pieces of other works (figures, front matter, data-series records) that the default /works view leaves out
include_pulled= - true adds pulled works (retracted, withdrawn or removed: is_pulled) that the default /works view leaves out
```

> **Note:**
> OpenAlex uses **snake_case** for all parameters: `per_page`, `group_by`, `api_key`.

## Filter Syntax

```bash
# Single filter
?filter=publication_year:2024

# Multiple filters (AND)
?filter=publication_year:2024,is_oa:true

# Multiple values (OR) - up to 100 values
?filter=type:article|book|dataset

# Negation
?filter=type:!paratext

# AND within one field: repeat the filter (don't use +: HTTP libraries send it as %2B, a 400)
?filter=institutions.country_code:fr,institutions.country_code:gb

# Comparison
?filter=cited_by_count:>100
?filter=publication_year:<2020
?filter=publication_year:2020-2024
```

Every filter is free except the four sync filters: `from_created_date`, `from_updated_date`, `to_created_date`, `to_updated_date` (and sorting by `created_date` or `updated_date`). They show what changed, and keeping up to date is the paid service (daily sync, Member+ and Partner plans); without one they return `403 "Plan upgrade required"` (don't retry it). The data itself is free: see [Sync](/access/sync/).

## Common Filter Fields

### Works
```
authorships.author.id         - Author's OpenAlex ID
authorships.institutions.id   - Institution's OpenAlex ID
primary_location.source.id    - Journal/source ID
topics.id                     - Topic ID
publication_year              - Year (integer)
cited_by_count                - Citations (integer)
is_oa                         - Open access (boolean)
type                          - article, book, dataset, etc.
has_fulltext                  - Has searchable fulltext (boolean)
```

### Authors
```
last_known_institutions.id    - Last known institution (from their most recent papers)
current_institutions.id       - Where they work now, set by them or their institution (empty for most)
works_count                   - Number of works
cited_by_count                - Total citations
```

## Common Patterns

### Get works by author
```bash
# Step 1: Find author
/authors?search=Heather+Piwowar
# Response: id = "https://openalex.org/A5048491430"
# Step 2: Get works
/works?filter=authorships.author.id:A5048491430
```

### Who did what on a work (CRediT roles, editors, translators)
Each authorship has `contributor_roles`: the CRediT roles stated for that author, `editor` for the editors of an edited book, or `translator` for a work's translators, e.g.
`[{"id": "https://openalex.org/contributor-roles/methodology", "display_name": "Methodology"}]`. About 3 million works
have them; an empty list means none were stated. There's no works filter for roles yet, so to find works where a person
had a role, list their works and read the role on their own authorship:
```bash
/works?filter=authorships.author.id:A5068542997&per_page=100&select=id,display_name,authorships
# keep works where the authorship whose author.id is A5068542997 lists the role
```
All 16 roles (14 CRediT roles, editor, translator): `/contributor-roles`. [More](https://help.openalex.org/data/contributor-roles/)

### Get works from institution
```bash
# Step 1: Find institution
/institutions?search=MIT
# Step 2: Get works
/works?filter=authorships.institutions.id:I63966007
```

### Bulk DOI lookup (up to 100)
```bash
/works?filter=doi:10.1234/a|10.1234/b|10.1234/c&per_page=100
```

### Random sample
```bash
/works?sample=100&seed=42
```
A sample comes back in random order: `sort` with `sample` is a 400.

### Aggregate by field
```bash
/works?filter=publication_year:2024&group_by=topics.id
```

## Pricing

| Endpoint | Cost |
|----------|------|
| Singleton (`/works/W123`) | Free |
| List (`/works?filter=...`) | $0.0001 |
| Search (`?search=`) | $0.001 |
| Rerank (`rerank=true`), added to a page it reranks | +$0.001 (a reranked search: $0.002) |
| Content download (PDF) | $0.01 |

## Query Limits

| Limit | Value |
|-------|-------|
| OR values per filter | 100 |
| `per_page` max | 100 (200 still accepted) |
| `search=` / `search.semantic=` length | 1,500 characters below Member+ (400 "Search query too long"); the other `search.*` params, `.search` filters and `POST /` have no character cap |
| URL length (GET) | 8,190 bytes; `POST /` with OQL has no limit |
| `sample` max | 10,000 |
| Basic paging limit | 10,000 results |

## Error Handling

```python
def fetch_with_retry(url, max_retries=5):
    for attempt in range(max_retries):
        response = requests.get(url, timeout=30)
        if response.status_code == 200:
            return response.json()
        if response.status_code == 429 and '"daily_budget"' in response.text:
            raise Exception(f"Daily budget spent; it refills in {response.headers.get('X-RateLimit-Reset')} s")
        if response.status_code in [429, 500, 502, 503, 504]:
            # Wait Retry-After when sent (capped), else back off exponentially
            time.sleep(min(float(response.headers.get("Retry-After", 2 ** attempt)), 60))
            continue
        response.raise_for_status()  # other 4xx: fix the request, don't retry
    raise Exception("Max retries exceeded")
```

## Common Mistakes

| Mistake | Fix |
|---------|-----|
| Filter by name | Resolve to ID first |
| Default page size | Use `per_page=100` |
| Sequential ID lookups | Batch with `\|` operator |
| No error handling | Implement exponential backoff |
| Fetching all fields | Use `select=` for needed fields |
| Surprised by result counts | Default excludes the expansion corpus; add `corpus=all` to include it |

## Deprecated Features

See [Deprecations](/api/deprecations/) for full list. Key items:

- **Concepts** → Use Topics instead
- **`host_venue`** → Use `primary_location`
- **`grants`** → Use `funders` and `awards`

## Record pages on openalex.org

Every OpenAlex ID is a URL that opens a readable page, for scripts too: `https://openalex.org/W2741809807` returns server-rendered HTML with schema.org JSON-LD, or Markdown if you send `Accept: text/markdown`. Search and list pages aren't served to scripts. Prefer the API: it has more data and is faster; `/works/W2741809807` is free, and `/works?filter=openalex:W1|W2|...` fetches up to 100 records in one call.

## Links

- Full docs: https://help.openalex.org (machine index: https://help.openalex.org/llms.txt)
- API key: https://openalex.org/settings/api
- Help & support: https://help.openalex.org/how-to/support/
