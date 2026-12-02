<script setup lang="ts">
import { nextTick, ref } from 'vue'
import { modelPurposes, usesDefault } from './model-catalog'
import type { ModelCatalog, ModelCommand, ModelProfile, ModelPurpose, ModelsApi } from './model-catalog'

const props = defineProps<{ api: ModelsApi }>()
const emit = defineEmits<{ closed: [] }>()
const dialog = ref<HTMLDialogElement>()
const heading = ref<HTMLElement>()
const route = ref<HTMLSelectElement>()
const state = ref<ModelCatalog>()
const purpose = ref<ModelPurpose | 'default'>('default')
const form = ref<{ id?: string; endpoint: string; model: string; key: string; hasKey: boolean }>()
const pending = ref(false)
const problem = ref('')
const feedback = ref('')
const removing = ref(false)
const purposes = { default: '常用模型', ...modelPurposes } as const
const host = (endpoint: string) => new URL(endpoint).host

function edit(profile?: ModelProfile) {
  form.value = { ...(profile ?? { endpoint: '', model: '', hasKey: false }), key: '' }
  removing.value = false
}

async function open(target: ModelPurpose | 'default' = 'default') {
  if (dialog.value?.open) return
  purpose.value = target
  problem.value = feedback.value = ''
  state.value = undefined
  form.value = undefined
  dialog.value?.showModal()
  heading.value?.focus()
  if (pending.value) return
  pending.value = true
  try {
    state.value = await props.api.state()
    if (!state.value.profiles.length) edit()
    if (target !== 'default' && !form.value) await nextTick(() => route.value?.focus())
  } catch { problem.value = '无法读取本机模型设置。请关闭后重新打开。' }
  finally { pending.value = false }
}

async function change(command: ModelCommand) {
  if (pending.value) return false
  problem.value = feedback.value = ''
  pending.value = true
  try {
    state.value = await props.api.change(command)
    feedback.value = command.op === 'remove' ? '已移除模型。请为用到它的任务重新选模型。' : '设置已保存在本机。'
    return true
  } catch (error) {
    problem.value = error instanceof Error ? error.message : '模型设置未能保存，请重试。'
    return false
  } finally { pending.value = false }
}

async function save() {
  const value = form.value
  if (!value) return
  if (await change({ op: 'save', id: value.id, endpoint: value.endpoint, model: value.model, key: value.key.trim() })) {
    form.value = undefined
    if (purpose.value !== 'default') await nextTick(() => route.value?.focus())
  }
}

async function remove(id: string) {
  if (await change({ op: 'remove', id })) {
    form.value = undefined
    removing.value = false
  }
}

function closed() {
  form.value = undefined
  removing.value = false
  emit('closed')
}
defineExpose({ open })
</script>

<template>
  <dialog ref="dialog" class="model-settings title-dialog" aria-labelledby="model-catalog-heading"
    @cancel="pending && $event.preventDefault()" @close="closed">
    <header class="model-heading">
      <h2 id="model-catalog-heading" ref="heading" tabindex="-1">模型设置</h2>
      <button type="button" :disabled="pending" @click="dialog?.close()">完成</button>
    </header>
    <template v-if="state">
      <section aria-labelledby="model-route-heading">
        <h3 id="model-route-heading">任务用哪个模型</h3>
        <div class="model-fields">
          <label>任务用途
            <select v-model="purpose" :disabled="pending">
              <option v-for="(label, id) in purposes" :key="id" :value="id">{{ label }}</option>
            </select>
          </label>
          <label>本机模型
            <select ref="route" :value="state.routes[purpose] ?? ''" :disabled="pending"
              @change="change({ op: 'route', purpose, id: ($event.target as HTMLSelectElement).value || null })">
              <option value="">{{ purpose !== 'default' && usesDefault(purpose) ? '使用常用模型' : '尚未配置' }}</option>
              <option v-if="state.routes[purpose] && !state.profiles.some(({ id }) => id === state?.routes[purpose])"
                :value="state.routes[purpose]" disabled>原模型已移除</option>
              <option v-for="item in state.profiles" :key="item.id" :value="item.id">
                {{ item.model }} · {{ host(item.endpoint) }}{{ item.hasKey ? '' : ' · 需重填密钥' }}
              </option>
            </select>
          </label>
        </div>
      </section>
      <section aria-labelledby="local-model-heading">
        <header class="model-heading">
          <h3 id="local-model-heading">本机模型</h3>
          <button type="button" :disabled="pending" @click="edit()">添加模型</button>
        </header>
        <ul v-if="state.profiles.length" class="model-list">
          <li v-for="item in state.profiles" :key="item.id">
            <div><strong>{{ item.model }}</strong><small>{{ item.endpoint }}{{ item.hasKey ? '' : ' · 需重填密钥' }}</small></div>
            <button type="button" :disabled="pending" :aria-label="'编辑模型 ' + item.model" @click="edit(item)">编辑</button>
          </li>
        </ul>
        <form v-if="form" class="model-form" @submit.prevent="save">
          <label>HTTPS 接口地址
            <input v-model="form.endpoint" type="url" required maxlength="2048" autocomplete="off" spellcheck="false"
              placeholder="https://example.com/v1/chat/completions">
          </label>
          <label>模型名称<input v-model="form.model" required maxlength="200" autocomplete="off" spellcheck="false"></label>
          <label>密钥<input v-model="form.key" :required="!form.hasKey" type="password" maxlength="4096" autocomplete="new-password"></label>
          <small>{{ form.hasKey ? '同一服务的密钥可留空沿用。' : '密钥由本机安全存储保管。' }}</small>
          <div class="model-actions">
            <button v-if="form.id && !removing" type="button" :disabled="pending" @click="removing = true">移除模型</button>
            <button v-if="form.id && removing" type="button" :disabled="pending" @click="remove(form.id)">确认移除模型</button>
            <button type="button" :disabled="pending" @click="form = undefined">取消编辑</button>
            <button type="submit" class="primary ink-button" :disabled="pending || removing">保存模型设置</button>
          </div>
        </form>
      </section>
    </template>
    <p v-else-if="pending" role="status">正在读取本机模型…</p>
    <p v-if="problem" class="error" role="alert">{{ problem }}</p>
    <p v-if="feedback" role="status">{{ feedback }}</p>
  </dialog>
</template>

<style scoped>
.model-settings { box-sizing: border-box; max-width: min(38rem, calc(100vw - 1.5rem)); max-height: 88dvh; width: 100%; overflow-y: auto; padding: clamp(1rem, 4vw, 1.75rem); }
.model-heading, .model-actions, .model-list li { display: flex; align-items: center; justify-content: space-between; gap: .75rem; }
.model-heading :is(h2, h3) { margin: 0; }
section { margin-top: 1.25rem; border-top: 1px solid currentColor; padding-top: .8rem; }
.model-fields, .model-form { display: grid; gap: .65rem; margin-top: .65rem; min-width: 0; }
.model-fields { grid-template-columns: minmax(8rem, 1fr) minmax(0, 2fr); }
label { display: grid; gap: .25rem; min-width: 0; }
input, select { box-sizing: border-box; width: 100%; min-width: 0; }
.model-list { margin: .5rem 0; padding: 0; list-style: none; }
.model-list li { padding: .35rem 0; }
.model-list small { display: block; overflow-wrap: anywhere; }
.model-actions { justify-content: flex-end; flex-wrap: wrap; }
:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
@media (max-width: 34rem) { .model-fields { grid-template-columns: 1fr; } }
</style>
