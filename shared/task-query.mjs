export const MAX_QUERY_LENGTH = 200;

function normalize(value) {
  return String(value ?? "").normalize("NFKC").toLowerCase();
}

export function searchTasks(tasks, query, room) {
  if (query === undefined || query === "") return tasks;
  if (typeof query !== "string" || query.length > MAX_QUERY_LENGTH) {
    throw new Error(`query must be a string of at most ${MAX_QUERY_LENGTH} characters`);
  }
  const terms = [...new Set(normalize(query).trim().split(/\s+/u).filter(Boolean))];
  if (!terms.length) return tasks;
  const roster = new Map((room?.members ?? []).map((member) => [member.memberId, member]));
  return tasks.filter((task) => {
    const member = roster.get(task.assigneeMemberId);
    const owner = normalize([task.assignee, member?.displayName, member?.handle].join("\n"));
    let text;
    return terms.every((term) => {
      if (/^#\d+$/u.test(term)) return task.shortId === Number(term.slice(1));
      if (term.startsWith("@") && term.length > 1) return owner.includes(term.slice(1));
      text ??= normalize([
        task.title, task.progressNote, task.detail, owner,
        ...(task.artifacts ?? []).flatMap((artifact) => [artifact.label, artifact.path]),
      ].join("\n"));
      return text.includes(term);
    });
  });
}
