<script setup lang="ts">
import { foo } from "./a";

const value: number = foo(2);
</script>

<template><div>{{ value }}</div></template>
