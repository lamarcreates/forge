<script lang="ts">
  import ForgeShellPage from '#lib/ui/chrome/ForgeShellPage.svelte';

  const metrics = [
    { label: 'Online machines', value: '—', hint: '0 reporting' },
    { label: 'CPU utilization', value: '—', hint: 'Fleet average' },
    { label: 'Memory allocated', value: '—', hint: 'Across active hosts' },
    { label: 'Active workloads', value: '0', hint: 'Running & queued' },
  ] as const;

  const links = [
    { href: '/tokens', label: 'Open Token Tracking →', primary: true },
    { href: '/settings', label: 'Configure Settings →' },
  ] as const;
</script>

<ForgeShellPage
  pageTitle="Machines · Forge"
  eyebrow="Fleet overview"
  heading="Machines"
  subtitle="Live status, resource telemetry, and active agent workloads across every machine in your Forge fleet."
  statusText="0 machines reporting"
  {metrics}
  emptyHeading="No machines reporting yet"
  emptyBody="Fleet telemetry ingestion, machine health cards, and live workload inspection are staged for the upcoming milestones. Your full multi-harness token tracking workbench is live today under Tokens."
  commandHint="forge agent start"
  {links}
/>
