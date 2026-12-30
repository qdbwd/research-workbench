import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { useState, type ComponentProps } from 'react';
import { Button } from '../shared/ui/Button';
import { Dialog, DialogSteps } from '../shared/ui/Dialog';
import { MoreActions } from '../shared/ui/ActionDisclosure';
import { CuratorPanel } from './evolution/CuratorPanel';
import { EffectiveCapabilities } from './tools/EffectiveCapabilities';

afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllGlobals();});
it.each([
  {left: 120,right: 280,top:720,bottom:900,expected:'bottom-full'},
  {left:-90,right:70,top:200,bottom:380,expected:'left-0'},
])('P1-2 菜单遇视口边缘时翻转 $expected',async(bounds)=>{
  vi.stubGlobal('innerHeight',844);
  vi.stubGlobal('innerWidth',390);
  vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(this:HTMLElement){
    return DOMRect.fromRect(this.getAttribute('role')==='group' ? {x:bounds.left,y:bounds.top,width:bounds.right-bounds.left,height:bounds.bottom-bounds.top} : {x:30,y:300,width:36,height:36});
  });
  render(<MoreActions><Button variant="secondary">编辑</Button><Button variant="danger">删除</Button></MoreActions>);
  await userEvent.click(screen.getByRole('button',{name:'更多操作'}));
  expect(screen.getByRole('group')).toHaveClass(bounds.expected);
});
it('P1-2 IME Escape 不关闭菜单，普通 Escape 关闭并恢复触发焦点',async()=>{
  render(<MoreActions><Button>操作</Button></MoreActions>);
  const trigger=screen.getByRole('button',{name:'更多操作'});
  await userEvent.click(trigger);
  fireEvent.keyDown(document,{key:'Escape',isComposing:true,keyCode:229});
  expect(screen.getByRole('group')).toBeVisible();
  fireEvent.keyDown(document,{key:'Escape'});
  expect(screen.queryByRole('group')).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
});
function Workflow({onClose}:{onClose:()=>void}){
  const [step,show]=useState(false);
  return <Dialog title="外框" onClose={onClose}><DialogSteps><Button onClick={()=>show(true)}>进入步骤</Button>
    {step&&<Dialog title="编辑步骤" onClose={()=>show(false)}><input aria-label="草稿"/></Dialog>}
  </DialogSteps></Dialog>;
}
it('P1-3 外框 cancel 及外框 Escape 必须先结束活跃步骤',async()=>{
  const close=vi.fn();
  render(<Workflow onClose={close}/>);
  await userEvent.click(screen.getByRole('button',{name:'进入步骤'}));
  const outer=screen.getByRole('dialog',{name:'外框'});
  fireEvent(outer,new Event('cancel',{bubbles:true,cancelable:true}));
  expect(close).not.toHaveBeenCalled();
  expect(screen.queryByRole('region',{name:'编辑步骤'})).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button',{name:'进入步骤'}));
  fireEvent.keyDown(outer,{key:'Escape'});
  expect(close).not.toHaveBeenCalled();
  expect(screen.queryByRole('region',{name:'编辑步骤'})).not.toBeInTheDocument();
});
it('P1-3 步骤进入前滚动归零，IME 不误退', async()=>{
  render(<Workflow onClose={vi.fn()}/>);
  const scroll=document.querySelector<HTMLElement>('dialog .scrollbar-subtle')!;
  scroll.scrollTop=500;
  await userEvent.click(screen.getByRole('button',{name:'进入步骤'}));
  expect(scroll.scrollTop).toBe(0);
  fireEvent.keyDown(screen.getByRole('textbox',{name:'草稿'}),{key:'Escape',keyCode:229,isComposing:true});
  expect(screen.getByRole('region',{name:'编辑步骤'})).toBeVisible();
});
it.each([
 ['completed','整理完成'],
 ['cancelled','整理任务已取消'],
 ['failed','确定性整理异常'],
])('P1-4 恢复已在途整理的 %s 终态回执及刷新',async(status,receipt)=>{
  let current='running';
  const refresh=vi.fn();
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>Response.json(url.includes('/jobs?')
    ? [{id:'active',run_id:'r',status:current,error_message:current==='failed'?'确定性整理异常':null}]
    : {items:[],due:false})));
  const records={items:[],loading:false} as unknown as ComponentProps<typeof CuratorPanel>['records'];
  const node=(version:string)=><MemoryRouter><CuratorPanel version={version} refresh={refresh} records={records}/></MemoryRouter>;
  const view=render(node('1'));
  expect(await screen.findByRole('button',{name:'取消整理'})).toBeVisible();
  current=status;
  view.rerender(node('2'));
  await waitFor(()=>expect(refresh).toHaveBeenCalledTimes(1));
  expect(await screen.findByText(new RegExp(receipt))).toBeVisible();
  view.rerender(node('3'));
  await act(async()=>{});
  expect(refresh).toHaveBeenCalledTimes(1);
});
it('P1-8 有效工具详情复用唯一 native Dialog',async()=>{
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>Response.json(url.includes('/effective?')
    ? {policy_revision:1,tools:[{id:'builtin:read_source',name:'read_source',display_name:'读取材料正文',available:true}],skills:{available:true,explanation:'可用'}}
    : {definition:{name:'read_source',description:'读取',parameters:{type:'object',properties:{}}}})));
  render(<EffectiveCapabilities initialOpen/>);
  await userEvent.click(await screen.findByRole('button',{name:'查看读取材料正文详情'}));
  expect(document.querySelectorAll('dialog[open]')).toHaveLength(1);
  expect(screen.getByRole('region',{name:'读取材料正文'})).toBeVisible();
});
