<script setup lang="ts">
import { foo } from "./a";

const value: number = foo(1);
</script>

<template><div>{{ value }}</div></template>
