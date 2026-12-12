<script lang="ts">
  import ForgeShellPage from '#lib/ui/chrome/ForgeShellPage.svelte';

  const metrics = [
    { label: 'Active workloads', value: '0', hint: 'Currently executing' },
    { label: 'Queued workloads', value: '0', hint: 'Waiting for slots' },
    { label: 'Reporting machines', value: '—', hint: 'No agents connected' },
  ] as const;

  const links = [
    { href: '/', label: 'Back to Machines', primary: true },
    { href: '/tokens', label: 'Open Token Tracking →' },
  ] as const;
</script>

<ForgeShellPage
  pageTitle="Activity · Forge"
  eyebrow="Live workloads"
  heading="Activity"
  subtitle="Real-time stream of active and queued agent workloads across your fleet with filterable metadata, duration, log tails, and trace links."
  statusText="0 active · 0 queued"
  {metrics}
  emptyHeading="No workloads reported yet"
  emptyBody="Once fleet agents and distributed workers connect, running and queued tasks will stream here with machine, status, and harness filters plus an inline log and trace inspector."
  {links}
/>
