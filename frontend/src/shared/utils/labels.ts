const kinds:Record<string,string>={
  browser_screenshot:'浏览器截屏', tool_output:'工具输出', tool_result:'工具结果', output:'运行输出',
  model_output:'模型输出', assistant_output:'助手输出', stdout:'标准输出', stderr:'错误输出',
  reasoning:'思考记录', text:'正文', file:'上传文档', web:'网页', html:'网页', pdf:'PDF 文档',
  knowledge:'知识文章', source:'来源材料', manual:'手动操作', search:'搜索结果', browser:'浏览器观察',
  terminal:'命令执行', command_output:'命令输出', model_response:'模型响应', tool_response:'工具响应',
  backup:'备份', restore:'恢复', backup_restore:'备份恢复', verify:'校验', validate:'验证', create:'创建',
  queued:'排队中', running:'进行中', completed:'已完成', succeeded:'成功', failed:'失败', cancelled:'已取消',
  pending:'等待中', verifying:'校验中', restoring:'恢复中', preparing:'准备中', dumping:'导出中', idle:'空闲',
  snapshot:'快照', finished:'完成', installing:'安装中', write_file:'写入文件', edit_file:'编辑文件',
  delete_file:'删除文件', delete:'删除', move:'移动', rename:'重命名', mkdir:'创建目录',
};
export const displayKind=(value:string,fallback='其他记录')=>kinds[value]??fallback;
export const commandLine=(argv:string[])=>argv.map(arg=>/^[^\s"'\\]+$/u.test(arg)?arg:JSON.stringify(arg)).join(' ');
