<script lang="ts">
  import ForgeShellPage from '#lib/ui/chrome/ForgeShellPage.svelte';

  const metrics = [
    { label: 'Mounted volumes', value: '0', hint: 'Across fleet hosts' },
    { label: 'Total capacity', value: '—', hint: 'No snapshots yet' },
    { label: 'Storage alerts', value: '0', hint: 'Warning ≥80% · Critical ≥90%' },
  ] as const;

  const links = [
    { href: '/', label: 'Back to Machines', primary: true },
    { href: '/settings', label: 'Configure Settings →' },
  ] as const;
</script>

<ForgeShellPage
  pageTitle="Storage · Forge"
  eyebrow="Fleet capacity"
  heading="Storage"
  subtitle="Mounted volume utilization, free capacity, and warning/critical threshold alerts across every machine in your fleet."
  statusText="0 volumes reported"
  {metrics}
  emptyHeading="No storage volumes reported yet"
  emptyBody="Mounted disk snapshots and capacity alerts (warning at 80%, critical at 90%) will appear automatically as machines report storage telemetry."
  {links}
/>
