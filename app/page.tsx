const endpoints = [
  ["GET", "/api/health", "Service and database health"],
  ["GET", "/api/plans", "Plan catalogue and admin grant presets"],
  ["POST", "/api/auth/register", "Create account + personal workspace"],
  ["POST", "/api/auth/login", "Sign in (audience: user | admin)"],
  ["GET", "/api/workspace", "Plan, entitlements, usage meters, active grant"],
  ["GET/POST", "/api/projects", "List / create projects (quota enforced)"],
  ["POST", "/api/upgrade-requests", "Request a plan change"],
  ["GET", "/api/admin/stats", "Admin: platform totals"],
  ["GET/PATCH", "/api/admin/users[/id]", "Admin: customers, plan, role, suspension"],
  ["GET/POST", "/api/admin/grants", "Admin: give a person free capacity"],
  ["POST", "/api/admin/grants/:id/revoke", "Admin: revoke free capacity"],
  ["GET/POST", "/api/admin/requests[/id]", "Admin: approve / reject plan requests"],
  ["GET", "/api/admin/audit", "Admin: audit log"],
];

export default function Home() {
  return (
    <main style={{ maxWidth: 820, margin: "0 auto", padding: "64px 24px" }}>
      <h1 style={{ fontSize: 28, marginBottom: 4 }}>STORLYTIC Cloud API</h1>
      <p style={{ color: "#94a3b8", marginTop: 0 }}>Control-plane backend. All routes return JSON.</p>
      <table style={{ width: "100%", borderCollapse: "collapse", marginTop: 24, fontSize: 14 }}>
        <tbody>
          {endpoints.map(([m, p, d]) => (
            <tr key={p} style={{ borderTop: "1px solid #1e293b" }}>
              <td style={{ padding: "10px 8px", color: "#38bdf8", fontFamily: "monospace" }}>{m}</td>
              <td style={{ padding: "10px 8px", fontFamily: "monospace" }}>{p}</td>
              <td style={{ padding: "10px 8px", color: "#94a3b8" }}>{d}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
