// Writes values back into a Glide table row through the Glide API (Business plan and up), e.g. the new file id after
// an upload. The API token stays in our Secrets Manager secret, never in Glide.
//
// Secret: "glide": { "<app>": { "token": "…", "appId": "…", "table": "native-table-…", "uploadColumn": "<column id>", "drawingRowColumn": "<column id>" (optional) } }
// (appId, table and column ids are what Glide's Data Editor → "Show API" shows for the table.)
const ENDPOINT = 'https://api.glideapp.io/api/function/mutateTables';

export class GlideError extends Error {}

/** setColumns({ token, appId, table, rowId, values }) → sets the given columns on one row. */
export const createGlide = ({ fetchImpl = fetch, timeoutMs = 8000 } = {}) => ({
  setColumns: async ({ token, appId, table, rowId, values }) => {
    const res = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ appID: appId, mutations: [{ kind: 'set-columns-in-row', tableName: table, columnValues: values, rowID: rowId }] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new GlideError(`Glide API ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  },
});
