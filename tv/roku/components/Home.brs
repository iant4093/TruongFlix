sub initHome()
    m.homeView = m.top.findNode("homeView")
    m.hero = m.top.findNode("hero")
    m.heroImage = m.top.findNode("heroImage")
    m.shelfViews = [m.top.findNode("shelfOne"), m.top.findNode("shelfTwo")]
    m.shelfNames = [m.top.findNode("shelfName1"), m.top.findNode("shelfName2")]
    m.cells = [[],[]]
    for r = 0 to 1
        for c = 0 to 6
            cell = m.shelfViews[r].createChild("ShelfCard")
            cell.visible = false
            m.cells[r].push(cell)
        end for
    end for
    m.heroList = m.top.findNode("heroList")
    clearHome()
end sub

sub clearHome()
    m.homeView.visible = false
    m.heroImage.uri = ""
    m.top.findNode("panorama").uri = ""
    m.titleStack = []
    m.homeRow = -1
    m.homeCol = {}
    m.heroButton = 0
    m.quickPlay = false
    m.homeRows = []
    m.titleMap = {}
    m.heroItem = invalid
    m.featuredTitles = []
    m.featuredIndex = 0
    m.baseRows = []
    m.shelfSection = invalid
    for each shelf in m.cells
        for each card in shelf
            card.entry = {uri:"",title:"",meta:"",progress:0,portrait:true}
            card.visible = false
        end for
    end for
end sub

function picture(uri as dynamic) as string
    if getInterface(uri,"ifString") = invalid or uri = "" then return ""
    if left(uri,1) = "/" then return m.host + uri
    if left(uri,8) = "https://" or left(uri,7) = "http://" then return uri
    return ""
end function

sub setLibrary(data as object)
    m.library = data
    m.titleStack = []
    m.titleMap = {}
    for each entry in data.all
        m.titleMap[entry.key] = entry
    end for
    if data.clips <> invalid
        for each clip in data.clips
            m.titleMap[clip.key] = clip
        end for
    end if
    m.baseRows = data.rows
    ' A selected shelf uses the All titles grid. Keep its source section
    ' when progress or library changes replace the underlying title map.
    configureSection(true)
end sub

function sectionName() as string
    if m.activeTab = 1 then return "movies"
    if m.activeTab = 2 then return "tv"
    return "home"
end function

function inLibrarySection(item as dynamic, section as string) as boolean
    if item = invalid then return false
    if section = "movies" then return item.kind = "movie"
    if section = "tv" then return item.kind = "tv" or item.episodeRef <> invalid
    return true
end function

sub configureSection(refresh = false as boolean)
    data = m.library
    name = sectionName()
    if m.activeTab = 3 and m.shelf <> "" and m.shelfSection <> invalid then name = m.shelfSection
    if m.shelfSection = name and not refresh then return
    previous = ""
    if m.shelfSection = name and m.heroItem <> invalid then previous = m.heroItem.key
    if m.shelfSection <> invalid and m.shelfSection <> name
        m.homeRow = -1
        m.homeCol = {}
        m.heroButton = 0
    end if
    m.shelfSection = name
    m.useShelves = name = "home"
    m.sectionOrder = invalid
    m.homeRows = []
    m.heroItem = data.featured
    strips = m.baseRows
    if data.sections <> invalid and data.sections[name] <> invalid
        selected = data.sections[name]
        m.useShelves = selected.mode <> "All titles"
        m.sectionOrder = selected.keys
        if selected.rows <> invalid then strips = selected.rows
        m.heroItem = invalid
        if selected.featured <> invalid then m.heroItem = m.titleMap[selected.featured]
    end if
    if not inLibrarySection(m.heroItem,name) then m.heroItem = invalid
    ' Older hosts only send combined Home rows. Scope the visible copy and
    ' leave the original available when the viewer returns to Home.
    for each shelf in strips
        items = []
        if shelf.keys <> invalid
            for each id in shelf.keys
                if inLibrarySection(m.titleMap[id],name) then items.push(m.titleMap[id])
            end for
        else if shelf.items <> invalid
            for each item in shelf.items
                if inLibrarySection(item,name) then items.push(item)
            end for
        end if
        if items.count() > 0 then m.homeRows.push({id:shelf.id,title:shelf.title,items:items})
    end for
    if m.homeRows.count() = 0 and data.all.count() > 0
        m.homeRows.push({title:"All titles",items:baseTitles()})
        if m.homeRows[0].items.count() = 0 then m.homeRows = []
    end if
    m.library.rows = m.homeRows
    m.portrait = data.portrait = true
    if m.heroItem = invalid and m.homeRow < 0 then m.homeRow = 0
    if m.homeRow >= m.homeRows.count() then m.homeRow = 0
    m.featuredTitles = []
    m.featuredIndex = 0
    if m.heroItem = invalid
        m.heroImage.uri = ""
        return
    end if
    m.featuredTitles.push(m.heroItem)
    ' Only cycle through entries in the same visible section. Limit the
    ' carousel to five, with just one backdrop decoded at a time.
    for each row in m.homeRows
        for each choice in row.items
            if m.featuredTitles.count() = 5 then exit for
            if choice.episodeRef = invalid and picture(choice.backdrop) <> ""
                known = false
                for each existing in m.featuredTitles
                    if existing.key = choice.key then known = true
                end for
                if not known
                    if previous = choice.key then m.featuredIndex = m.featuredTitles.count()
                    m.featuredTitles.push(choice)
                end if
            end if
        end for
        if m.featuredTitles.count() = 5 then exit for
    end for
    showFeatured()
end sub

sub showFeatured()
    item = m.featuredTitles[m.featuredIndex]
    m.heroItem = item
    uri = picture(item.backdrop)
    if uri = ""
        m.heroImage.translation = [853,0]
        m.heroImage.width = 184
        m.heroImage.loadWidth = 184
        m.heroImage.loadHeight = 276
        uri = picture(item.poster)
    else
        m.heroImage.translation = [320,0]
        m.heroImage.width = 960
        m.heroImage.loadWidth = 960
        m.heroImage.loadHeight = 276
    end if
    if m.heroImage.uri <> uri then m.heroImage.uri = uri
    kinds = ""
    if item.genres <> invalid
        for i = 0 to item.genres.count()-1
            if i = 3 then exit for
            if kinds <> "" then kinds += "   ·   "
            kinds += item.genres[i]
        end for
    end if
    if kinds = "" then kinds = "Featured " + lcase(kindOfTitle(item))
    m.top.findNode("heroKind").text = kinds
    m.top.findNode("heroName").text = item.title
    m.top.findNode("heroMeta").text = caption(item)
    synopsis = item.overview
    if synopsis = invalid or synopsis = "" then synopsis = item.tagline
    if synopsis = invalid then synopsis = ""
    m.top.findNode("heroSummary").text = synopsis
    if synopsis = "" then m.top.findNode("heroActions").translation = [66,154] else m.top.findNode("heroActions").translation = [66,196]
    if item.progress <> invalid and item.progress > 0 then m.top.findNode("playText").text = "Resume" else m.top.findNode("playText").text = "Play"
    m.heroList.visible = item.myList <> invalid and item.episodeRef = invalid
    if not m.heroList.visible and m.heroButton = 2 then m.heroButton = 0
    position = ""
    if m.featuredTitles.count() > 1 then position = (m.featuredIndex+1).toStr()+" / "+m.featuredTitles.count().toStr()
    m.top.findNode("heroIndex").text = position
end sub

sub paintActions()
    active = not m.inTabs and m.homeRow = -1
    buttons = ["play","info"]
    if m.heroList.visible then buttons.push("list")
    for i = 0 to buttons.count()-1
        button = buttons[i]
        variant = "default"
        if not active and i = 0 then variant = "idle"
        if active and m.heroButton = i then variant = "focus"
        icon = button
        if button = "list"
            shape = "disc"
            if m.heroItem.myList then icon = "check" else icon = "plus"
        else
            shape = "pill"
            label = m.top.findNode(button+"Text")
            if variant = "default" then label.color = "0xffffffff" else label.color = "0x141414ff"
        end if
        if variant <> "default" then icon += "-focus"
        fill = m.top.findNode(button+"Fill")
        glyph = m.top.findNode(button+"Icon")
        bg = "pkg:/images/"+shape+"-"+variant+".png"
        art = "pkg:/images/"+icon+".png"
        if fill.uri <> bg then fill.uri = bg
        if glyph.uri <> art then glyph.uri = art
    end for
end sub

function shelfColumn(row as integer) as integer
    if row < 0 then return 0
    index = m.homeCol[row.toStr()]
    if index = invalid or index >= m.homeRows[row].items.count() then return 0
    return index
end function

sub paintShelf(slot as integer, index as integer)
    view = m.shelfViews[slot]
    view.visible = index >= 0 and index < m.homeRows.count()
    if not view.visible then return
    row = m.homeRows[index]
    m.shelfNames[slot].text = row.title
    portrait = m.portrait and row.id <> "continue"
    column = shelfColumn(index)
    size = 5
    stride = 231
    if portrait
        size = 7
        stride = 165
    end if
    start = int(column/size)*size
    for i = 0 to 6
        card = m.cells[slot][i]
        card.visible = i < size and start+i < row.items.count()
        if card.visible
            item = row.items[start+i]
            card.translation = [i*stride,39]
            uri = artwork(item)
            if not portrait and picture(item.backdrop) <> "" then uri = picture(item.backdrop)
            ratio = item.progress
            if ratio = invalid or ratio < 0 or ratio > 1 then ratio = 0
            meta = kindOfTitle(item)
            if item.year <> invalid then meta += "   ·   " + item.year.toStr()
            if item.hint <> invalid and item.hint <> "" then meta = item.hint
            card.entry = {title:item.title, meta:meta, uri:uri, progress:ratio, portrait:portrait, resume:row.id = "continue", listed:item.myList = true}
            card.selected = not m.inTabs and index = m.homeRow and start+i = column
        end if
    end for
end sub

sub paintHome()
    if not m.homeView.visible then return
    m.hero.visible = m.heroItem <> invalid and m.homeRow <= 0
    if m.hero.visible
        paintActions()
        m.shelfViews[0].visible = false
        paintShelf(1,0)
    else
        topRow = m.homeRow - 1
        if topRow < 0 then topRow = 0
        paintShelf(0, topRow)
        paintShelf(1, topRow+1)
    end if
    if m.inTabs
        m.status.text = "OK to select    ·    Down for home    ·    Back for profiles"
    else if m.homeRow < 0
        hint = "Down for shelves"
        if m.heroButton = 2
            if m.heroItem.myList then hint = "Remove from My List" else hint = "Add to My List"
        end if
        if m.featuredTitles.count() > 1 then hint += "    ·    Rewind / Fast Forward for more"
        m.status.text = hint+"    ·    * Library options"
    else if m.homeRows.count() > 0
        row = m.homeRows[m.homeRow]
        col = shelfColumn(m.homeRow)
        item = row.items[col]
        m.status.text = (col+1).toStr() + " / " + row.items.count().toStr() + "      " + item.title + "    ·    " + caption(item)
    end if
end sub

function homeKey(key as string) as boolean
    if key = "up"
        if m.homeRow <= 0 and (m.homeRow < 0 or m.heroItem = invalid)
            focusTabs(true)
            return true
        end if
        m.homeRow -= 1
    else if key = "down"
        if m.homeRow + 1 < m.homeRows.count() then m.homeRow += 1
    else if key = "left" or key = "right" or key = "fastforward" or key = "rewind"
        if m.homeRow < 0
            if (key = "fastforward" or key = "rewind") and m.featuredTitles.count() > 1
                count = m.featuredTitles.count()
                if key = "rewind" then m.featuredIndex += count-1 else m.featuredIndex += 1
                m.featuredIndex = m.featuredIndex mod count
                m.heroButton = 0
                showFeatured()
            else if key = "left" or key = "rewind"
                if m.heroButton > 0 then m.heroButton -= 1
            else if m.heroButton = 0 or (m.heroButton = 1 and m.heroList.visible)
                m.heroButton += 1
            end if
        else
            col = shelfColumn(m.homeRow)
            if key = "left" then col -= 1
            if key = "right" then col += 1
            if key = "rewind" then col -= 5
            if key = "fastforward" then col += 5
            if col < 0 then col = 0
            total = m.homeRows[m.homeRow].items.count()
            if col >= total then col = total-1
            m.homeCol[m.homeRow.toStr()] = col
        end if
    else if key = "OK" or key = "play"
        item = m.heroItem
        if m.homeRow >= 0 then item = m.homeRows[m.homeRow].items[shelfColumn(m.homeRow)]
        if item <> invalid
            if key = "OK" and m.homeRow < 0 and m.heroButton = 2 and m.heroList.visible
                id = val(item.key.tokenize("-")[1])
                request("mylist", {profile:m.profile.id, key:m.key, kind:item.kind, id:id, value:not item.myList})
            else if item.episodeRef <> invalid
                playItem({type:"episode",id:item.episodeRef,label:item.title})
            else
                m.quickPlay = key = "play" or (m.homeRow < 0 and m.heroButton = 0)
                request("title",invalid,m.query+"&item="+item.key)
            end if
        end if
        return true
    else
        return false
    end if
    paintHome()
    return true
end function
