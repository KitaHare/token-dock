// 构建工具处理的资源文件的类型（没有 import，是全局声明）。
declare module '*.svg?raw' {
  const content: string;
  export default content;
}
declare module '*.css';
