import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {validateManagedCodexRequest,managedCodexOutput,managedRuntimeError} from '../src/cli/accounts/runtime-protocol.ts';
import {sensitiveRequest,serverRequest,clientResponse} from '../src/cli/accounts/runtime-extensions.ts';
const cases=JSON.parse(await readFile(new URL('./fixtures/account-management/relay-protocol.json',import.meta.url)));
const cwd='/synthetic/workspace';
test('relay contract rich creation/resume, effort/correlation and scoped methods are structurally compatible without dropping fields',()=>{
 for(const c of cases){
  const before=JSON.stringify(c.params);
  if(['account/read','account/rateLimits/read','config/write','command/exec'].includes(c.method))
   assert.throws(()=>validateManagedCodexRequest(c.method,c.params,cwd));
  else assert.doesNotThrow(()=>validateManagedCodexRequest(c.method,c.params,cwd),c.method);
  assert.equal(JSON.stringify(c.params),before);
 }
 for(const c of cases.filter(c=>['thread/start','thread/resume','turn/start','thread/list'].includes(c.method)))assert.equal(!!sensitiveRequest(c.method,c.params),true);
});
test('rich structural allowlist denies arbitrary config, broad sandbox, relative paths, external schemas and missing correlation',()=>{
 const rich=cases.find(c=>c.method==='thread/start').params;
 for(const patch of [{config:{sandbox_mode:'danger-full-access'}},{sandbox:'danger-full-access'},
  {config:{skills:{config:[{path:'../private',enabled:true}]}}},{config:{mcp_servers:{bad:{command:'x',args:[],env:{TOKEN:'SYNTHETIC'}}}}},
  {dynamicTools:[{type:'function',name:'tool',description:'test',inputSchema:{type:'object',$ref:'https://remote/schema'}}]}])
   assert.throws(()=>validateManagedCodexRequest('thread/start',{...rich,...patch},cwd));
 assert.throws(()=>validateManagedCodexRequest('turn/steer',{threadId:'thread-a',input:[]},cwd));
 assert.throws(()=>validateManagedCodexRequest('turn/start',{threadId:'thread-a',input:[{type:'text',text:'x',text_elements:[{byteRange:{start:0,end:100}}]}]},cwd));
});
test('model efforts survive safe projection and skill errors do not disclose raw diagnostics',()=>{
 const model={id:'gpt-6-sol',supportedReasoningEfforts:[{reasoningEffort:'medium',description:'balanced'},{reasoningEffort:'vendor_effort'}]};
 const result=managedCodexOutput('model/list',{data:[model]},{method:'model/list',params:{}}).value;
 assert.deepEqual(result.data[0].supportedReasoningEfforts,model.supportedReasoningEfforts);
 const skills=managedCodexOutput('skills/list',{data:[{cwd,skills:[],errors:[{message:'SYNTHETIC_SECRET_ERROR'}]}]},{method:'skills/list',params:{}}).value;
 assert.equal(JSON.stringify(skills).includes('SYNTHETIC_SECRET'),false);assert.equal(skills.data[0].errors.length,1);
});
test('history, goal and action replies retain requested-thread authority and reject foreign references',()=>{
 for(const method of ['thread/turns/list','thread/items/list','thread/goal/get','thread/backgroundTerminals/list','thread/name/set']){
  const call={method,params:{threadId:'thread-a'}};
  assert.equal(managedCodexOutput(method,{data:[]},call).association.threadId,'thread-a');
  assert.throws(()=>managedCodexOutput(method,{goal:{threadId:'foreign'}},call));
 }
});
test('server tool requests and responses are bounded, thread-bound and reject secret-input forms',()=>{
 assert.doesNotThrow(()=>serverRequest('item/tool/call',{threadId:'thread-a',tool:'gestalt_quiz',arguments:{}}));
 assert.throws(()=>serverRequest('item/tool/call',{tool:'gestalt_quiz',arguments:{}}));
 assert.throws(()=>serverRequest('command/exec',{threadId:'thread-a'}));
 assert.throws(()=>serverRequest('item/tool/requestUserInput',{threadId:'thread-a',questions:[{id:'q',header:'q',question:'secret',isSecret:true}]}));
 assert.doesNotThrow(()=>clientResponse('item/tool/call',{contentItems:[{type:'inputText',text:'synthetic'}],success:true}));
 assert.throws(()=>clientResponse('item/tool/call',{contentItems:[{type:'image',url:'https://private'}],success:true}));
});

test('history failures retain safe classifications without native IDs, URLs or private exception details',()=>{
 const missing=managedRuntimeError('thread/resume',{code:-32600,message:'no rollout found for thread id SYNTHETIC_PRIVATE_ID'});
 assert.deepEqual(missing,{code:-32600,message:'no rollout found for thread id'});
 assert.deepEqual(managedRuntimeError('thread/read',{code:-32600,message:'thread SYNTHETIC_PRIVATE_ID already has an active writer'}),{code:-32600,message:'thread managed already has an active writer'});
 assert.equal(JSON.stringify(managedRuntimeError('thread/resume',{code:-1,message:'https://SYNTHETIC_PRIVATE_ERROR'})).includes('SYNTHETIC_'),false);
});
