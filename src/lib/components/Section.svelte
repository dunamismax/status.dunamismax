<script lang="ts">
  import type { Snippet } from 'svelte';
  // A page's first section carries its one <h1>; later sections use <h2> and the normal spacing.
  let { title, first = true, children }: { title: string; first?: boolean; children: Snippet } = $props();
</script>

<section class={first ? 'section first-section' : 'section'}>
  <div class="section-heading">
    {#if first}<h1>{title}</h1>{:else}<h2>{title}</h2>{/if}
  </div>
  {@render children()}
</section>
