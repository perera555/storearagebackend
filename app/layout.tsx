export const metadata = { title: "STORLYTIC Cloud API" };

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en">
      <body style={{ margin: 0, fontFamily: "system-ui, sans-serif", background: "#0b1220", color: "#e2e8f0" }}>
        {children}
      </body>
    </html>
  );
}
