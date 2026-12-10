/**
 * search_entities(institutions | sources, topic_ids) ranks from the works (oxjob #3111).
 *
 * An institution's or source's own `topics` list holds only its 25 biggest topics, so the entity filter `topics.id:T`
 * means "T is among its top 25", not "it has works on T": Mayo Clinic, with the most amyloidosis works of any
 * institution, isn't in amyloidosis' list because amyloidosis isn't among Mayo's 25 biggest topics. So the ranking comes
 * from the works API instead: group the works carrying T by institution (with its sub-units, the lineage, as
 * group_works and the institution_ids filter count) or by primary source, then fetch those records. works_in_topic is
 * the entity's count of works on T. The works API returns at most 200 groups, so the 200 with the most works on T are
 * ranked. (An OQL table pages through every group and can filter groups by some of their own fields, but takes neither
 * raw_filter nor a name search, so it would need this path beside it; worth it if paging past 200 is ever asked for.)
 *
 * The other filters run on the entity records, so they mean what they mean without a topic. To find the right 200 when
 * a filter is narrow, the caller also narrows the works where they can say it: a source's type, open access or country
 * (exact: a work has one primary source), an institution's country or type (a lower bound: a university's count
 * includes works signed only by its hospital, a sub-unit of another type, so those institutions are counted again
 * without it). When a name or a filter the works can't say (an APC, an h-index, raw_filter) leaves the 200 short of the
 * whole, the name search or the entities whose own topic list names T add up to 100 more, counted the same way.
 */
import type { ListResponse, OpenAlexClient } from "./openalex";
import { GROUP_BY_FIELDS } from "./filters";
import { shortId } from "./ids";
import { pool as inParallel } from "./pool";

/** The works API's group_by limit: page 1, up to 200 groups. */
export const TOPIC_RANK_POOL = 200;
/** The most ids one `openalex:` filter takes. */
const IDS_PER_CALL = 100;
/** Counts taken one entity at a time when a group_by left them out (rare): at most this many per call. */
const SINGLE_COUNTS = 40;

export type TopicRankKind = "institutions" | "sources";
type Sort = "relevance" | "works_count" | "cited_by_count" | "h_index";
/** works: on the topic, once counted; floor: the candidate search's count, a lower bound when the counts weren't whole. */
type Row = { entity: any; works: number | null; floor?: number };

const GROUP_BY: Record<TopicRankKind, string> = {
  institutions: GROUP_BY_FIELDS.institution,   // authorships.institutions.lineage
  sources: GROUP_BY_FIELDS.source,             // primary_location.source.id
};

// What shapeEntity reads for a list row (full = false), plus the sort keys.
const SELECT: Record<TopicRankKind, string[]> = {
  institutions: ["id", "display_name", "works_count", "cited_by_count", "ror", "country_code", "type", "summary_stats"],
  sources: [
    "id", "display_name", "works_count", "cited_by_count", "type", "issn_l", "host_organization_name", "is_oa", "is_in_doaj",
    "is_core", "summary_stats", "apc_usd", "country_code",
  ],
};

const ENTITY_SORT: Record<Exclude<Sort, "relevance">, string> = {
  works_count: "works_count:desc", cited_by_count: "cited_by_count:desc", h_index: "summary_stats.h_index:desc",
};

export interface TopicRankInput {
  kind: TopicRankKind;
  /** Topic ids joined with "|" (any of them), for the entity filter of the topic-list fallback. */
  topics: string;
  /** The works that find the candidates: topics.id plus filters narrowing them as the entity filters do. */
  worksFilter: string;
  /** The works that count works_in_topic: topics.id plus only the narrowing that keeps every count whole. */
  countFilter: string;
  /** Filters for the entity endpoint (no topic filter): every one is applied to the records. */
  entityFilters: string[];
  query?: string;
  /** works_count = works on the topic; relevance = the name search's order (only with a query). */
  sort: Sort;
  limit: number;
  page: number;
}

export interface TopicRankResult {
  rows: Row[];
  /** Entities ranked (after the filters). */
  total: number;
  /** Of those, how many the name search or the topic-list fallback added past the 200. */
  added: number;
  /** The group_by came back full: entities past the 200th by works on the topic aren't all ranked. */
  poolFull: boolean;
  groupBy: string;
  /** The works group_by that finds them (its response carries the OQL echo). */
  groupData: ListResponse;
}

export async function rankByTopicWorks(client: Pick<OpenAlexClient, "get">, input: TopicRankInput): Promise<TopicRankResult> {
  const { kind, query, worksFilter, countFilter } = input;
  const groupBy = GROUP_BY[kind];
  const groupData = await client.get<ListResponse>("/works", { filter: worksFilter, group_by: groupBy, per_page: TOPIC_RANK_POOL });
  const groups = groupData.group_by ?? [];
  const works = new Map<string, number>();
  for (const g of groups) {
    const id = g.key && g.key !== "unknown" ? shortId(g.key) : null;
    if (id && !works.has(id)) works.set(id, g.count);
  }
  const ids = [...works.keys()];
  const poolFull = groups.length >= TOPIC_RANK_POOL;
  const countsWhole = worksFilter === countFilter;
  const start = (input.page - 1) * input.limit;
  const base = { poolFull, groupBy, groupData };
  const select = [...SELECT[kind], ...(query ? ["relevance_score"] : [])].join(",");

  /** These ids' records that pass the filters and the name search, in this order, 100 ids a call. */
  const fetchRows = async (list: string[]): Promise<Row[]> => {
    const pages = await Promise.all(
      chunked(list).map((c) =>
        client.get<ListResponse>(`/${kind}`, {
          search: query || undefined,
          filter: [`openalex:${c.join("|")}`, ...input.entityFilters].join(","),
          per_page: c.length,
          select,
        })
      )
    );
    const found = new Map(pages.flatMap((d) => d.results ?? []).map((e) => [shortId(e?.id) ?? "", e]));
    return list.flatMap((id) => (found.has(id) ? [{ entity: found.get(id), works: countsWhole ? works.get(id) ?? null : null, floor: works.get(id) }] : []));
  };

  // No other filter, no name and the works order: the page is the groups' page; fetch just its records.
  if (!input.entityFilters.length && !query && input.sort === "works_count") {
    return { ...base, rows: await fetchRows(ids.slice(start, start + input.limit)), total: ids.length, added: 0 };
  }

  // Otherwise every candidate is fetched, counted, ordered and paged, the same way for every page.
  let rows = await fetchRows(ids);
  let added = 0;
  if (poolFull && (query || input.entityFilters.length)) {
    // A name, or a filter the works can't say, can match entities past the 200: up to 100 more from the name search
    // (any entity with that name) or from the entities whose own topic list names the topic.
    const more = await client.get<ListResponse>(`/${kind}`, {
      search: query || undefined,
      filter: [...(query ? [] : [`topics.id:${input.topics}`]), ...input.entityFilters].join(",") || undefined,
      sort: query ? undefined : ENTITY_SORT[input.sort === "relevance" ? "works_count" : input.sort],
      per_page: IDS_PER_CALL,
      select,
    });
    const extra = (more.results ?? []).filter((e) => !works.has(shortId(e?.id) ?? "")).map((e) => ({ entity: e, works: null }));
    rows = rows.concat(extra);
    added = extra.length;
  }
  await countWorks(client, rows.filter((r) => r.works === null), countFilter, groupBy);
  for (const r of rows) r.works ??= r.floor ?? null;
  const before = rows.length;
  rows = rows.filter((r) => r.works !== 0);   // a name match with no works on the topic
  added -= before - rows.length;

  const num = (v: unknown) => (typeof v === "number" ? v : -1);
  const key: (r: Row) => number =
    input.sort === "cited_by_count" ? (r) => num(r.entity.cited_by_count)
    : input.sort === "h_index" ? (r) => num(r.entity.summary_stats?.h_index)
    : input.sort === "relevance" ? (r) => num(r.entity.relevance_score)
    : (r) => num(r.works);
  rows.sort((a, b) => key(b) - key(a));   // stable: ties keep the works order
  return { ...base, rows: rows.slice(start, start + input.limit), total: rows.length, added };
}

/** Fill each row's works on the topic: one group_by per 100 ids, then one count each for any it left out. */
async function countWorks(client: Pick<OpenAlexClient, "get">, rows: Row[], countFilter: string, groupBy: string) {
  if (!rows.length) return;
  const byId = new Map(rows.map((r) => [shortId(r.entity.id) ?? "", r]));
  const exact = groupBy === GROUP_BY.sources;   // one primary source per work: a source the groups leave out has none
  await Promise.all(
    chunked([...byId.keys()]).map(async (c) => {
      const g = await client.get<ListResponse>("/works", { filter: `${countFilter},${groupBy}:${c.join("|")}`, group_by: groupBy, per_page: TOPIC_RANK_POOL });
      for (const x of g.group_by ?? []) {
        const r = byId.get(shortId(x.key) ?? "");
        if (r) r.works = x.count;
      }
      if (exact) for (const id of c) byId.get(id)!.works ??= 0;
    })
  );
  // Co-authors' institutions can crowd an institution out of its own group list: count those one at a time.
  const left = rows.filter((r) => r.works === null).slice(0, SINGLE_COUNTS);
  await inParallel(left, 6, async (r) => {
    const d = await client.get<ListResponse>("/works", { filter: `${countFilter},${groupBy}:${shortId(r.entity.id)}`, per_page: 1, select: "id" });
    r.works = d.meta?.count ?? null;
  });
}

function chunked(ids: string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += IDS_PER_CALL) out.push(ids.slice(i, i + IDS_PER_CALL));
  return out;
}
