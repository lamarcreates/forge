<script lang="ts">
  import ForgeShellPage from '#lib/ui/chrome/ForgeShellPage.svelte';

  const metrics = [
    { label: 'Queued jobs', value: '0', hint: 'Waiting in priority lanes' },
    { label: 'Running jobs', value: '0', hint: 'Active worker leases' },
    { label: 'Available slots', value: '—', hint: '0 workers online' },
  ] as const;

  const links = [
    { href: '/', label: 'Back to Machines', primary: true },
    { href: '/activity', label: 'View Activity →' },
  ] as const;
</script>

<ForgeShellPage
  pageTitle="Queue · Forge"
  eyebrow="Distributed jobs"
  heading="Forge Queue"
  subtitle="Distributed job queue and compute load balancer across machines, threads, priority lanes, and worker concurrency slots."
  statusText="0 queued · 0 running"
  {metrics}
  emptyHeading="No jobs in the queue"
  emptyBody="Per-machine concurrency slot matrices, priority queue lanes, D3 throughput charts, and job submission controls arrive with the queue engine and worker milestones."
  commandHint="forge worker start"
  {links}
/>
